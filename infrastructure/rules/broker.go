// Linux-only service. Never handle source, scripts or worker errors as log text.
package main

import (
	"context"
	"encoding/binary"
	"encoding/json/v2"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/user"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const socketDir = "/run/digitable-rules/"

func listener(fd int) *net.UnixListener {
	f := os.NewFile(uintptr(fd), "listener")
	defer f.Close()
	l, err := net.FileListener(f)
	if err != nil {
		log.Fatal("socket activation required")
	}
	return l.(*net.UnixListener)
}

func authorized(c *net.UnixConn, name string) bool {
	raw, err := c.SyscallConn()
	if err != nil {
		return false
	}
	var peer *syscall.Ucred
	if raw.Control(func(fd uintptr) { peer, _ = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED) }) != nil || peer == nil || peer.Uid == 0 {
		return false
	}
	// NSS resolves the current systemd DynamicUser on each accept.
	u, err := user.Lookup(name)
	return err == nil && u.Uid == strconv.Itoa(int(peer.Uid))
}

// EOF means shutdown(SHUT_WR), required by the submission protocol. POLLHUP
// (unlike POLLRDHUP) indicates that the caller has also closed its read side.
func watch(ctx context.Context, cancel context.CancelFunc, c *net.UnixConn) {
	raw, err := c.SyscallConn()
	if err != nil {
		cancel()
		return
	}
	t := time.NewTicker(10 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			var closed bool
			err = raw.Control(func(fd uintptr) {
				p := struct {
					fd              int32
					events, revents int16
				}{fd: int32(fd)}
				_, _, e := syscall.Syscall(syscall.SYS_POLL, uintptr(unsafe.Pointer(&p)), 1, 0)
				closed = (e != 0 && e != syscall.EINTR) || p.revents != 0
			})
			if err != nil || closed {
				cancel()
				return
			}
		}
	}
}

func duration(kind byte) time.Duration {
	switch kind {
	case build:
		return 30 * time.Second
	case move:
		return time.Second
	default:
		return 5 * time.Second
	}
}

func outputMax(kind byte) int {
	switch kind {
	case decode:
		return 16 * mib
	case build, encode:
		return artifactMax
	case probe:
		return 1
	default:
		return frameMax + 4
	}
}

func dispatch(ctx context.Context, slot string, j job) result {
	c, err := (&net.Dialer{}).DialContext(ctx, "unix", socketDir+slot+".sock")
	if err != nil {
		return failure(unavailable)
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	// The internal socket stays full duplex. Its closure cancels the job.
	buf := net.Buffers{[]byte{j.kind},
		binary.BigEndian.AppendUint32(nil, uint32(len(j.stdin))), j.stdin,
		binary.BigEndian.AppendUint32(nil, uint32(len(j.bundle))), j.bundle}
	if _, err = buf.WriteTo(c); err != nil {
		return failure(unavailable)
	}
	code, err := readN(c, 1)
	if err != nil || int(code[0]) >= len(statuses) {
		return failure(unavailable)
	}
	if code[0] != ok {
		return failure(code[0])
	}
	// Reserve the exact maximum once. Repeated buffer growth would exceed the
	// broker budget during a full-size RGBA transfer alongside two live games.
	b := make([]byte, outputMax(j.kind)+1)
	n, err := io.ReadFull(c, b)
	if err != io.ErrUnexpectedEOF {
		return failure(invalid)
	}
	if j.kind >= initialize {
		return execution(j.kind, b[:n])
	}
	return result{ok, b[:n]}
}

func run(c *net.UnixConn, slot string, j job, input []byte) result {
	ctx, cancel := context.WithTimeout(context.Background(), duration(j.kind))
	defer cancel()
	go watch(ctx, cancel, c)
	res := dispatch(ctx, slot, j)
	if j.kind == decode && res.status == ok {
		if len(res.data) != pixels(input) {
			return failure(invalid)
		}
		// Encode receives only fixed dimensions and exactly one RGBA plane.
		res = dispatch(ctx, slot, job{encode, append(frame(input), res.data...), nil})
	}
	if ctx.Err() != nil {
		return failure(timeout)
	}
	return res
}

type pool struct {
	role, caller, runner string
	slots                chan string
	mu                   sync.Mutex
	start                time.Time
	attempts             int
}

func (p *pool) admit() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if time.Since(p.start) >= time.Second {
		p.start = time.Now()
		p.attempts = 0
	}
	p.attempts++
	return p.attempts <= 32
}

func (p *pool) request(c *net.UnixConn, h *header) result {
	b, err := readFrame(c, 4096)
	if err != nil || !boundedJSON(b) || json.Unmarshal(b, h, json.RejectUnknownMembers(true)) != nil || !h.valid(p.role, p.runner) {
		return failure(invalid)
	}
	if (h.Op == "build" || h.Op == "image") && !exact(b, "v", "op", "requestId", "inputBytes", "attachmentBytes") {
		return failure(invalid)
	}
	if !p.admit() || !capacity() {
		return failure(busy)
	}
	var slot string
	select {
	case slot = <-p.slots:
		defer func() { p.slots <- slot }()
	default:
		return failure(busy)
	}
	in, err := readN(c, h.Input)
	if err != nil {
		return failure(invalid)
	}
	data, err := readN(c, h.Attachment)
	if err != nil {
		return failure(invalid)
	}
	if _, err = readN(c, 1); err != io.EOF {
		return failure(invalid)
	}
	j, valid := h.prepare(in, data)
	if !valid {
		return failure(invalid)
	}
	return run(c, slot, j, in)
}

func (p *pool) handle(c *net.UnixConn) {
	defer c.Close()
	start := time.Now()
	c.SetReadDeadline(start.Add(2 * time.Second))
	if !authorized(c, p.caller) {
		return
	}
	var h header
	res := p.request(c, &h)
	log.Printf("role=%s status=%s elapsed_ms=%d", p.role, statuses[res.status], time.Since(start).Milliseconds())
	if !idPattern.MatchString(h.ID) {
		return
	}
	rep := reply{Version: 1, ID: h.ID, Status: statuses[res.status]}
	if h.Op == "build" || h.Op == "image" {
		rep.Attachment = len(res.data)
	} else {
		rep.Input = len(res.data)
	}
	b, _ := json.Marshal(rep)
	c.SetWriteDeadline(time.Now().Add(2 * time.Second))
	buf := net.Buffers{frame(b), res.data}
	buf.WriteTo(c)
	if res.status == invalid || res.status == busy {
		// The decision and response precede any disposal of a rejected body.
		// Closing a Unix socket with unread data would reset the peer instead
		// of delivering a clean EOF. Keep the original read deadline and cap.
		c.CloseWrite()
		io.CopyN(io.Discard, c, frameMax+artifactMax)
	}
}

func (p *pool) serve(l *net.UnixListener) {
	pending := make(chan struct{}, 8)
	for {
		c, err := l.AcceptUnix()
		if err != nil {
			log.Fatal("listener unavailable")
		}
		select {
		case pending <- struct{}{}:
			go func() { defer func() { <-pending }(); p.handle(c) }()
		default:
			c.Close()
		}
	}
}

func capacity() bool {
	var info syscall.Sysinfo_t
	if syscall.Sysinfo(&info) != nil || info.Totalram*uint64(info.Unit) < 5*1024*mib || runtime.NumCPU() < 4 {
		return false
	}
	const root = "/sys/fs/cgroup/rules.slice/"
	current := readInt(root + "memory.current")
	return readInt(root+"memory.max") == 1792*mib && readInt(root+"memory.swap.max") == 0 &&
		readInt(root+"pids.max") == 336 && current < 1664*mib && current >= 0
}

func broker(runner string) {
	debug.SetMemoryLimit(90 * mib)
	if !digestPattern.MatchString(runner) || !capacity() {
		log.Fatal("insufficient rules capacity or missing cgroup accounting")
	}
	publish := &pool{role: "publish", caller: "app", runner: runner, slots: make(chan string, 1)}
	play := &pool{role: "play", caller: "game-server", runner: runner, slots: make(chan string, 2)}
	listeners := map[string]*net.UnixListener{}
	for _, fd := range []int{3, 4} {
		l := listener(fd)
		listeners[l.Addr().String()] = l
	}
	for _, p := range []*pool{publish, play} {
		if listeners[socketDir+p.role+".sock"] == nil {
			log.Fatal("wrong listener")
		}
		for i := range cap(p.slots) {
			slot := fmt.Sprintf("%s%d", p.role, i)
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			res := dispatch(ctx, slot, job{kind: probe})
			cancel()
			if res.status != ok || string(res.data) != "1" {
				log.Fatalf("isolation probe failed for %s", slot)
			}
			p.slots <- slot
		}
	}
	log.Print("rules isolation ready")
	go publish.serve(listeners[socketDir+"publish.sock"])
	play.serve(listeners[socketDir+"play.sock"])
}

func main() {
	os.Clearenv()
	runtime.GOMAXPROCS(2)
	if os.Geteuid() == 0 {
		log.Fatal("unprivileged identity required")
	}
	switch {
	case len(os.Args) == 3 && os.Args[1] == "broker":
		broker(os.Args[2])
	case len(os.Args) == 5 && os.Args[1] == "launch":
		launch(os.Args[2], os.Args[3], os.Args[4])
	default:
		log.Fatal("invalid configuration")
	}
}
