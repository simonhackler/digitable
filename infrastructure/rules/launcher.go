package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var profiles = [...]string{"probe", "build", "decode", "encode", "run", "run", "run"}

func readInt(path string) int {
	b, err := os.ReadFile(path)
	if err != nil {
		return -1
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return -1
	}
	return n
}

func set(path, value string) bool {
	return os.WriteFile(path, []byte(value), 0600) == nil
}

// DelegateSubgroup keeps the launcher out of the job subtree. clone3 places
// runsc in it atomically, before the first instruction or helper fork.
func jobGroup(kind byte) (string, *os.File) {
	b, err := os.ReadFile("/proc/self/cgroup")
	cg := strings.TrimSpace(string(b))
	if err != nil || !strings.HasPrefix(cg, "0::/rules.slice/") || !strings.HasSuffix(cg, "/supervisor") {
		log.Fatal("missing delegated cgroup")
	}
	parent := "/sys/fs/cgroup" + strings.TrimSuffix(cg[3:], "/supervisor")
	dir := parent + "/job"
	if !set(parent+"/cgroup.subtree_control", "+cpu +memory +pids") {
		log.Fatal("missing controllers")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		cleanup(dir)
	}
	if os.Mkdir(dir, 0700) != nil {
		log.Fatal("job cgroup unavailable")
	}
	memory, tasks, quota := 256*mib, 64, 25000
	switch kind {
	case build:
		memory, tasks, quota = 1024*mib, 128, 100000
	case decode, encode:
		quota = 50000
	}
	for name, n := range map[string]int{"memory.max": memory, "memory.swap.max": 0, "pids.max": tasks, "memory.oom.group": 1} {
		if !set(dir+"/"+name, strconv.Itoa(n)) || readInt(dir+"/"+name) != n {
			log.Fatal("missing resource limit")
		}
	}
	if !set(dir+"/cpu.max", fmt.Sprintf("%d 100000", quota)) || syscall.Access(dir+"/cgroup.kill", 2) != nil ||
		readInt(dir+"/memory.peak") < 0 {
		log.Fatal("missing job controls")
	}
	f, err := os.Open(dir)
	if err != nil {
		log.Fatal("missing job cgroup")
	}
	return dir, f
}

func kill(dir string) {
	if !set(dir+"/cgroup.kill", "1") {
		log.Fatal("job kill failed")
	}
}

func cleanup(dir string) {
	kill(dir)
	end := time.Now().Add(time.Second)
	for {
		if os.Remove(dir) == nil {
			return
		}
		if time.Now().After(end) {
			log.Fatal("job cleanup failed")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type capped struct {
	b        bytes.Buffer
	max      int
	cancel   context.CancelFunc
	exceeded bool
}

func (w *capped) Write(b []byte) (int, error) {
	if len(b) > w.max-w.b.Len() {
		w.exceeded = true
		w.cancel()
		return 0, errors.New("output limit")
	}
	return w.b.Write(b)
}

func sandbox(ctx context.Context, runsc, configs string, j job) result {
	dir, group := jobGroup(j.kind)
	defer cleanup(dir)
	defer group.Close()
	if os.Mkdir("/tmp/scratch", 0700) != nil || os.Chmod("/tmp/scratch", 0777) != nil {
		return failure(unavailable)
	}
	if j.kind >= initialize && os.WriteFile("/tmp/game.js", j.bundle, 0444) != nil {
		return failure(unavailable)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stdout := &capped{max: outputMax(j.kind), cancel: cancel}
	stderr := &capped{max: 8192, cancel: cancel}
	cmd := exec.CommandContext(ctx, runsc,
		"--rootless", "--ignore-cgroups", "--platform=systrap", "--network=none",
		"--directfs=false", "--overlay2=none", "--host-uds=none", "--host-fifo=none",
		"--gvisor-marker-file", "--root=/tmp/state", "--log=/dev/null",
		"run", "--bundle="+configs+"/"+profiles[j.kind], "job")
	cmd.Env = []string{"GOMAXPROCS=2"}
	cmd.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: true, CgroupFD: int(group.Fd())}
	cmd.Stdin = bytes.NewReader(j.stdin)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.Cancel = func() error { kill(dir); return nil }
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	if err != nil && cmd.Process == nil {
		log.Printf("runsc start failed: %v", err)
	}
	if j.kind == probe && err != nil {
		log.Printf("probe exit: %v cancelled=%t", err, ctx.Err() != nil)
	}
	log.Printf("profile=%s peak_bytes=%d", profiles[j.kind], readInt(dir+"/memory.peak"))
	switch {
	case stdout.exceeded || stderr.exceeded:
		return failure(limit)
	case ctx.Err() != nil:
		return failure(timeout)
	case cmd.Process == nil:
		return failure(unavailable)
	case err != nil:
		return failure(crash)
	default:
		return result{ok, stdout.b.Bytes()}
	}
}

// One connection per activation. The unit stays active through cleanup;
// systemd also destroys its private tmpfs and kills the whole service cgroup
// on launcher failure, before starting another activation of this slot.
func launch(role, runsc, configs string) {
	l := listener(3)
	l.SetDeadline(time.Now().Add(2 * time.Second))
	c, err := l.AcceptUnix()
	l.Close()
	if err != nil {
		return
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	if !authorized(c, "rules-broker") {
		return
	}
	b, err := readN(c, 1)
	if err != nil {
		return
	}
	kind := b[0]
	if int(kind) >= len(profiles) || (kind != probe && ((role == "play" && kind < initialize) || (role == "publish" && kind > initialize))) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), duration(kind))
	defer cancel()
	stdin, err := readFrame(c, 16*mib+1028)
	if err != nil {
		return
	}
	bundle, err := readFrame(c, artifactMax)
	if err != nil {
		return
	}
	go watch(ctx, cancel, c)
	res := sandbox(ctx, runsc, configs, job{kind, stdin, bundle})
	c.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err = c.Write([]byte{res.status}); err == nil {
		c.Write(res.data)
	}
}
