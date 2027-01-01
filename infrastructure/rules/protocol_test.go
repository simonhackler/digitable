package main

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"net"
	"strings"
	"testing"
	"time"
)

func TestExecution(t *testing.T) {
	b := []byte(`{"checkpoint":{},"seats":{"0":{"actions":[]}}}`)
	if r := execution(restore, frame(b)); r.status != ok || !bytes.Equal(r.data, b) {
		t.Fatal("valid execution")
	}
	null := frame([]byte("null"))
	if execution(move, null).status != ok || execution(restore, null).status == ok {
		t.Fatal("null result")
	}
	for _, bad := range [][]byte{
		append(frame(b), 0), frame(b)[:len(b)], append(frame(b), frame(b)...), {0xff, 0xff, 0xff, 0xff},
		frame([]byte(`{"checkpoint":{},"seats":{},"secret":1}`)),
		frame([]byte(`{"checkpoint":{"a":1,"\u0061":2},"seats":{}}`)),
		frame([]byte(`{"checkpoint":{"a":1e9999},"seats":{}}`)),
		frame([]byte("{\"checkpoint\":\"\xff\",\"seats\":{}}")),
		frame([]byte(`{"checkpoint":{},"seats":{}} []`)),
	} {
		if execution(move, bad).status == ok {
			t.Fatal("malformed result accepted")
		}
	}
}

func TestJSONLimits(t *testing.T) {
	for _, b := range []string{
		`{"v":1,"v":1}`, `[] []`, `["\ud800"]`, `1e-500`, `9007199254740992`,
		`1.00000000000000001`, `{"nested":{"\u005f_proto__":1}}`, `{"x\n":1}`,
		strings.Repeat("[", 65) + strings.Repeat("]", 65),
		"[" + strings.Repeat("0,", 99999) + "0]",
	} {
		if boundedJSON([]byte(b)) {
			t.Fatal("invalid JSON accepted")
		}
	}
	for _, b := range []string{`{"id":"constructor"}`, `"valueOf"`, `1.250`, `1.00e1`, `-0e-500`, `-300e-2`} {
		if !boundedJSON([]byte(b)) {
			t.Fatalf("rejected valid JSON: %s", b)
		}
	}
}

func TestBinding(t *testing.T) {
	in := []byte(`{"table":{},"numPlayers":2,"seed":"x"}`)
	b := []byte("module")
	runner := digest([]byte("runner"))
	h := header{1, strings.Repeat("a", 32), "preflight", len(in), len(b), digest(b), runner}
	if !h.valid("publish", runner) || h.valid("play", runner) || h.valid("publish", h.BundleDigest) {
		t.Fatal("invalid role or pin")
	}
	if _, ok := h.prepare(in, []byte("modulE")); ok {
		t.Fatal("accepted changed bundle")
	}
	j, ok := h.prepare(in, b)
	if !ok || j.kind != initialize || !bytes.Equal(j.stdin, frame([]byte(`{"v":1,"op":"initialize","input":{"table":{},"numPlayers":2,"seed":"x"}}`))) || !bytes.Equal(j.bundle, b) {
		t.Fatal("incorrect I/O")
	}
	raw, _ := json.Marshal(h)
	if json.Unmarshal(append(raw[:len(raw)-1], []byte(`,"command":"bad"}`)...), &h, json.RejectUnknownMembers(true)) == nil {
		t.Fatal("caller-controlled command")
	}
}

func TestInput(t *testing.T) {
	moveBytes := []byte(`{"checkpoint":{},"submission":{"revision":0,"seat":"0","action":{"move":"draw","args":[]}}}`)
	if !validInput(move, moveBytes) || validInput(restore, moveBytes) ||
		validInput(move, bytes.Replace(moveBytes, []byte(`"args":[]`), []byte(`"args":[],"ignoreStaleStateID":true`), 1)) ||
		validInput(initialize, []byte(`{"table":{},"numPlayers":21,"seed":0}`)) {
		t.Fatal("wrong execution input shape")
	}
}

func TestOutputOverflow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := capped{max: 8192, cancel: cancel}
	if _, err := w.Write(make([]byte, 8192)); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("x")); err == nil || !w.exceeded || ctx.Err() == nil || w.b.Len() != 8192 {
		t.Fatal("overflow did not immediately cancel the child")
	}
}

func TestBinaryLimits(t *testing.T) {
	if pixels([]byte(`{"width":2048,"height":2048}`)) != 16*mib || pixels([]byte(`{"width":2049,"height":1}`)) != 0 {
		t.Fatal("pixel boundary")
	}
	if !sources([]byte(`{"gameBytes":2,"setupBytes":1}`), []byte("éx")) {
		t.Fatal("UTF-8 lengths")
	}
	for _, m := range []string{
		`{"gameBytes":1,"setupBytes":2}`,
		`{"gameBytes":2,"setupBytes":0}`,
		`{"gameBytes":1,"setupBytes":1,"path":"game.ts"}`,
	} {
		if sources([]byte(m), []byte("ab")) {
			t.Fatal("bad source lengths or unexpected fields")
		}
	}
	if sources([]byte(`{"gameBytes":1,"setupBytes":1}`), []byte("é")) {
		t.Fatal("split UTF-8 character")
	}
}

func TestDisconnect(t *testing.T) {
	path := t.TempDir() + "/test"
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	client, err := net.DialUnix("unix", nil, l.Addr().(*net.UnixAddr))
	if err != nil {
		t.Fatal(err)
	}
	server, err := l.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go watch(ctx, cancel, server)
	client.CloseWrite()
	select {
	case <-ctx.Done():
		t.Fatal("half-close cancelled work")
	case <-time.After(60 * time.Millisecond):
	}
	client.Close()
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("disconnect did not cancel work")
	}
}
