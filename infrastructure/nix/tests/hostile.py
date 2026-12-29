import hashlib
import json
from pathlib import Path
import secrets
import socket
import struct
import sys
import time


def send(bundle, *, role="play", op="restore", payload=None, **changes):
    sock = socket.socket(socket.AF_UNIX)
    sock.settimeout(36)
    request = secrets.token_hex(16)
    body = b'{"checkpoint":{}}'
    if op in ("initialize", "preflight"):
        body = b'{"table":{},"numPlayers":2,"seed":"x"}'
    if payload is not None:
        body = json.dumps(payload).encode()
    header = dict(v=1, op=op, requestId=request, attachmentBytes=len(bundle), inputBytes=len(body))
    if op not in ("build", "image"):
        header.update(bundleDigest=hashlib.sha256(bundle).hexdigest(), runnerDigest=sys.argv[2])
    header.update(changes)
    data = json.dumps(header).encode()
    sock.connect(f"/run/digitable-rules/{role}.sock")
    sock.sendall(struct.pack(">I", len(data)) + data + body + bundle)
    sock.shutdown(socket.SHUT_WR)
    return sock, request, op


def reply(call):
    sock, request, op = call
    with sock, sock.makefile("rb") as stream:
        size, = struct.unpack(">I", stream.read(4))
        assert 0 < size <= 4096
        header = json.loads(stream.read(size))
        assert header["requestId"] == request
        assert header["v"] == 1
        data = stream.read()
        if op in ("build", "image"):
            assert not header["inputBytes"]
            assert len(data) == header["attachmentBytes"]
            if op == "image" and data:
                assert data[8:12] == b"WEBP"
        else:
            assert not header["attachmentBytes"]
            assert len(data) == header["inputBytes"]
        assert bool(data) == (header["status"] == "ok")
        return header["status"]


good = b"export default {restore:()=>({checkpoint:{},seats:{}})}"
hang = b"export default {};for(;;){}"
mode = sys.argv[1]
if mode == "play":
    status = reply(send(good))
    assert status == "ok", status
    assert reply(send(good, bundleDigest="0" * 64)) == "invalid"
    assert reply(send(good, runnerDigest="0" * 64)) == "invalid"
    assert reply(send(good, op="preflight")) == "invalid"
    for bad in [
        b"throw Error('canary-private-error');export default {}",
        b"Deno.readTextFileSync('/etc/passwd');" + good,
        b"Deno.env.get('DATABASE_URL');" + good,
        b"Deno.stdout.writeSync(new Uint8Array([0]));" + good,
        b"export default {restore:()=>({checkpoint:{},seats:{},extra:1})}",
        b"export default {};for(;;)Deno.stderr.writeSync(new Uint8Array(8192));",
        b"export default {};for(;;)Deno.stdout.writeSync(new Uint8Array(65536));",
        b"export default {};let a=[];for(;;)a.push(new Uint8Array(1<<23).fill(1));",
        b"export default {};let a=[];for(;;)a.push(new Worker('data:text/javascript,for(;;){}',{type:'module'}));",
    ]:
        assert reply(send(bad)) in {"limit", "crash", "invalid", "timeout", "unavailable"}
    first = send(hang)
    second = send(hang)
    time.sleep(0.1)
    assert reply(send(good)) == "busy"
    first[0].close()
    time.sleep(0.3)
    assert reply(send(good)) == "ok"
    assert reply(second) == "timeout"
elif mode == "publish":
    root = Path(sys.argv[3])
    image = (root / "pixel.webp").read_bytes()
    for width in (1, 2):
        result = reply(send(image, role="publish", op="image", payload=dict(width=width, height=1)))
        assert (result == "ok") == (width == 1), result
    game = (root / "game.ts").read_bytes()
    setup = (root / "setup/setup.generated.ts").read_bytes()
    for suffix in (b"", b'import "node:fs";'):
        files = [dict(path="game.ts", bytes=len(game)),
                 dict(path="setup/setup.generated.ts", bytes=len(setup + suffix))]
        status = reply(send(game + setup + suffix, role="publish", op="build", payload=dict(files=files)))
        assert (status == "ok") == (not suffix), status
elif mode == "available":
    assert reply(send(good)) == "ok"
elif mode == "hang":
    send(hang, role="publish", op="preflight")[0].recv(4096)
elif mode == "wrong-peer":
    try:
        reply(send(good))
    except (OSError, struct.error):
        sys.exit(0)
    raise AssertionError("unauthorized peer received a reply")
elif mode == "unavailable":
    assert reply(send(good)) != "ok"
else:
    raise AssertionError("unexpected test mode")
