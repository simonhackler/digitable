import {
	check,
	frameBytes,
	integer,
	measureJson,
	parseJson,
	shape,
	validateOperation
} from './protocol.mjs';
import runtime from 'file:///game.js';

function read(length) {
	const bytes = new Uint8Array(length);
	for (let offset = 0; offset < length;) {
		const count = Deno.stdin.readSync(bytes.subarray(offset));
		check(count > 0);
		offset += count;
	}
	return bytes;
}

function execute(request) {
	shape(request, ['v', 'op', 'input']);
	const { v, op, input } = request;
	check(v === 1);
	validateOperation(op, input);
	if (op === 'initialize') return runtime.initialize(input);
	if (op === 'move') return runtime.move(input.checkpoint, input.submission);
	return runtime.restore(input.checkpoint);
}

try {
	const length = new DataView(read(4).buffer).getUint32(0);
	integer(length, 1, frameBytes);
	const request = parseJson(read(length));
	check(Deno.stdin.readSync(new Uint8Array(1)) === null);
	const { text, size } = measureJson(execute(request));
	const frame = new Uint8Array(4 + size);
	new DataView(frame.buffer).setUint32(0, size);
	new TextEncoder().encodeInto(text, frame.subarray(4));
	for (let offset = 0; offset < frame.length;) {
		const count = Deno.stdout.writeSync(frame.subarray(offset));
		check(count > 0);
		offset += count;
	}
} catch {
	Deno.exit(1);
}
