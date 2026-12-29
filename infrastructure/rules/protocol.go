package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"io"
	"math"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	mib         = 1 << 20
	frameMax    = 2 * mib
	artifactMax = 4 * mib
)

type header struct {
	Version      int    `json:"v"`
	ID           string `json:"requestId"`
	Op           string `json:"op"`
	Input        int    `json:"inputBytes"`
	Attachment   int    `json:"attachmentBytes"`
	BundleDigest string `json:"bundleDigest,omitempty"`
	RunnerDigest string `json:"runnerDigest,omitempty"`
}

type reply struct {
	Version    int    `json:"v"`
	ID         string `json:"requestId"`
	Status     string `json:"status"`
	Input      int    `json:"inputBytes"`
	Attachment int    `json:"attachmentBytes"`
}

type result struct {
	status byte
	data   []byte
}

const (
	ok byte = iota
	busy
	invalid
	unavailable
	timeout
	limit
	crash
)

var statuses = [...]string{"ok", "busy", "invalid", "unavailable", "timeout", "limit", "crash"}

func failure(s byte) result { return result{status: s} }

func readN(r io.Reader, n int) ([]byte, error) {
	b := make([]byte, n)
	_, err := io.ReadFull(r, b)
	return b, err
}

func readFrame(r io.Reader, max int) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil || n > uint32(max) {
		return nil, io.ErrUnexpectedEOF
	}
	return readN(r, int(n))
}

func frame(b []byte) []byte {
	return append(binary.BigEndian.AppendUint32(nil, uint32(len(b))), b...)
}

func digest(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

var idPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
var digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (h header) valid(role, runner string) bool {
	if h.Version != 1 || !idPattern.MatchString(h.ID) || h.Input < 1 || h.Attachment < 1 || h.Attachment > artifactMax {
		return false
	}
	switch h.Op {
	case "build", "image":
		if role != "publish" || h.RunnerDigest != "" || h.BundleDigest != "" {
			return false
		}
		if h.Op == "build" {
			return h.Input <= 64<<10 && h.Attachment <= 2*mib
		}
		return h.Input <= 1024
	case "preflight":
		if role != "publish" {
			return false
		}
	case "initialize", "move", "restore":
		if role != "play" {
			return false
		}
	default:
		return false
	}
	return h.RunnerDigest == runner && digestPattern.MatchString(h.BundleDigest) && h.Input <= frameMax-len(h.prefix())-1
}

func (h header) prefix() string {
	op := h.Op
	if op == "preflight" {
		op = "initialize"
	}
	return `{"v":1,"op":"` + op + `","input":`
}

// Match the protocol client's safeKey check before the JS consumer ever
// materializes an object from a worker response.
func safeKey(key string) bool {
	switch key {
	case "prototype", "__proto__", "constructor", "toString", "toLocaleString",
		"valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
		"__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__":
		return false
	}
	return len(key) <= 1024 && strings.IndexFunc(key, unicode.IsControl) < 0
}

func validNumber(s string) bool {
	if len(s) > 64 {
		return false
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil || math.Abs(n) > 9007199254740991 {
		return false
	}
	if math.Trunc(n) != n || !strings.ContainsAny(s, ".eE") {
		return true
	}
	// Refuse any nonzero fractional part rounded to an integer, including
	// underflow. The token length bound makes larger exponents equivalent.
	mantissa, exponent, _ := strings.Cut(strings.ToLower(s), "e")
	e, _ := strconv.ParseInt(exponent, 10, 8)
	whole, fraction, _ := strings.Cut(mantissa, ".")
	digits := whole + fraction
	return !strings.ContainsAny(digits[min(len(digits), max(0, len(whole)+int(e))):], "123456789")
}

// jsontext checks UTF-8, surrogate pairs, grammar and duplicate (including
// escaped) object names as we go. Bound work before unmarshalling anything.
func boundedJSON(b []byte) bool {
	d := jsontext.NewDecoder(bytes.NewReader(b))
	for count := 0; ; {
		t, err := d.ReadToken()
		if err != nil || d.StackDepth() > 64 {
			return false
		}
		switch t.Kind() {
		case '}', ']':
			count--
		case '"':
			if kind, i := d.StackIndex(d.StackDepth()); kind == '{' && i%2 == 1 && !safeKey(t.String()) {
				return false
			}
		case '0':
			if !validNumber(t.String()) {
				return false
			}
		}
		count++
		if count > 100000 {
			return false
		}
		if d.StackDepth() == 0 {
			_, err = d.ReadToken()
			return err == io.EOF
		}
	}
}

func exact(b []byte, keys ...string) bool {
	var m map[string]jsontext.Value
	if json.Unmarshal(b, &m) != nil || len(m) != len(keys) {
		return false
	}
	for _, key := range keys {
		if m[key] == nil || m[key].Kind() == 'n' {
			return false
		}
	}
	return true
}

// Check the operation boundary only. The room validates the checkpoint and
// the semantic meaning of an execution against its own trusted facts.
func validInput(kind byte, b []byte) bool {
	var in struct {
		Table      jsontext.Value `json:"table"`
		NumPlayers int            `json:"numPlayers"`
		Seed       jsontext.Value `json:"seed"`
		Checkpoint jsontext.Value `json:"checkpoint"`
		Submission jsontext.Value `json:"submission"`
	}
	if json.Unmarshal(b, &in, json.RejectUnknownMembers(true)) != nil {
		return false
	}
	if kind == initialize {
		return in.Checkpoint == nil && in.Submission == nil && in.Table.Kind() == '{' && in.NumPlayers >= 1 &&
			in.NumPlayers <= 20 && (in.Seed.Kind() == '"' || in.Seed.Kind() == '0')
	}
	if in.Checkpoint.Kind() != '{' {
		return false
	}
	if kind == restore {
		return exact(b, "checkpoint")
	}
	var sub struct {
		Revision *uint64 `json:"revision"`
		Seat     string  `json:"seat"`
		Action   struct {
			Move string         `json:"move"`
			Args jsontext.Value `json:"args"`
		} `json:"action"`
	}
	var args []jsontext.Value
	return exact(b, "checkpoint", "submission") && json.Unmarshal(in.Submission, &sub, json.RejectUnknownMembers(true)) == nil &&
		sub.Revision != nil && sub.Seat != "" && safeKey(sub.Seat) && sub.Action.Move != "" && safeKey(sub.Action.Move) &&
		sub.Action.Args.Kind() == '[' && json.Unmarshal(sub.Action.Args, &args) == nil && len(args) <= 1
}

type dimensions struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

func pixels(input []byte) int {
	var d dimensions
	if json.Unmarshal(input, &d, json.RejectUnknownMembers(true)) != nil || d.Width < 1 || d.Width > 2048 || d.Height < 1 || d.Height > 2048 {
		return 0
	}
	return d.Width * d.Height * 4
}

type sourceFile struct {
	Path  string `json:"path"`
	Bytes int    `json:"bytes"`
}

var filePath = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_./-]*$`)

func sources(input, data []byte) bool {
	var manifest struct {
		Files []sourceFile `json:"files"`
	}
	if json.Unmarshal(input, &manifest, json.RejectUnknownMembers(true)) != nil || len(manifest.Files) > 128 {
		return false
	}
	seen := map[string]bool{}
	for _, f := range manifest.Files {
		if !filePath.MatchString(f.Path) || path.Clean(f.Path) != f.Path || seen[f.Path] || f.Bytes <= 0 || f.Bytes > len(data) || !utf8.Valid(data[:f.Bytes]) {
			return false
		}
		data = data[f.Bytes:]
		seen[f.Path] = true
	}
	return len(data) == 0 && seen["game.ts"]
}

type job struct {
	kind          byte
	stdin, bundle []byte
}

const (
	probe byte = iota
	build
	decode
	encode
	initialize
	move
	restore
)

func (h header) prepare(input, attachment []byte) (job, bool) {
	switch h.Op {
	case "build":
		if !boundedJSON(input) || !sources(input, attachment) {
			return job{}, false
		}
		return job{build, append(frame(input), attachment...), nil}, true
	case "image":
		if !boundedJSON(input) || pixels(input) == 0 {
			return job{}, false
		}
		return job{decode, append(frame(input), attachment...), nil}, true
	}
	body := append([]byte(h.prefix()), input...)
	body = append(body, '}')
	if digest(attachment) != h.BundleDigest || !boundedJSON(body) {
		return job{}, false
	}
	j := job{initialize, frame(body), attachment}
	switch h.Op {
	case "move":
		j.kind = move
	case "restore":
		j.kind = restore
	}
	return j, validInput(j.kind, input)
}

func execution(kind byte, output []byte) result {
	r := bytes.NewReader(output)
	body, err := readFrame(r, frameMax)
	if err != nil || r.Len() != 0 || !boundedJSON(body) {
		return failure(invalid)
	}
	if !(kind == move && bytes.Equal(bytes.TrimSpace(body), []byte("null"))) && !exact(body, "checkpoint", "seats") {
		return failure(invalid)
	}
	return result{ok, body}
}
