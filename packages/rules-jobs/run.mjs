import {
	check,
	frameBytes,
	id,
	integer,
	list,
	measureJson,
	parseJson,
	record,
	shape,
	text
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
	switch (op) {
		case 'initialize':
			shape(input, ['table', 'numPlayers', 'seed']);
			record(input.table);
			integer(input.numPlayers, 1, 20);
			if (typeof input.seed !== 'number') text(input.seed);
			return runtime.initialize(input);
		case 'move':
			shape(input, ['checkpoint', 'submission']);
			record(input.checkpoint);
			shape(input.submission, ['revision', 'seat', 'action']);
			integer(input.submission.revision);
			id(input.submission.seat);
			shape(input.submission.action, ['move', 'args']);
			id(input.submission.action.move);
			list(input.submission.action.args, 1);
			return runtime.move(input.checkpoint, input.submission);
		case 'restore':
			shape(input, ['checkpoint']);
			record(input.checkpoint);
			return runtime.restore(input.checkpoint);
		default:
			throw new Error('Unsupported operation');
	}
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
