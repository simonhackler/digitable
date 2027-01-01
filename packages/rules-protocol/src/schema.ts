import { bytes, check, safeKey } from './json';

export function record(value: unknown): asserts value is Record<string, unknown> {
	check(typeof value === 'object' && value !== null && !Array.isArray(value));
}

export function shape(
	value: unknown,
	required: string[],
	optional: string[] = []
): asserts value is Record<string, unknown> {
	record(value);
	check(required.every((key) => Object.hasOwn(value, key)));
	check(Object.keys(value).every((key) => required.includes(key) || optional.includes(key)));
}

export function integer(
	value: unknown,
	min = 0,
	max = Number.MAX_SAFE_INTEGER
): asserts value is number {
	check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
}

export function list(value: unknown, max: number): asserts value is unknown[] {
	check(Array.isArray(value) && value.length <= max);
}

export function text(value: unknown): asserts value is string {
	check(typeof value === 'string' && value.length <= 1024 && bytes(value) <= 1024);
}

export function id(value: unknown): asserts value is string {
	check(typeof value === 'string' && value.length > 0 && safeKey(value));
}

export function ids(value: unknown, max = 4096): asserts value is string[] {
	list(value, max);
	for (const entry of value) id(entry);
	check(new Set(value).size === value.length);
}

// Shared by the socket client and the isolated Deno entry point.
export function validateOperation(op: unknown, input: unknown) {
	if (op === 'initialize') {
		shape(input, ['table', 'numPlayers', 'seed']);
		record(input.table);
		integer(input.numPlayers, 1, 20);
		if (typeof input.seed !== 'number') text(input.seed);
		return;
	}
	check(op === 'move' || op === 'restore');
	shape(input, op === 'move' ? ['checkpoint', 'submission'] : ['checkpoint']);
	record(input.checkpoint);
	if (op === 'restore') return;
	const { submission } = input;
	shape(submission, ['revision', 'seat', 'action']);
	integer(submission.revision);
	id(submission.seat);
	shape(submission.action, ['move', 'args']);
	id(submission.action.move);
	list(submission.action.args, 1);
}

export function decodeSources(input: unknown, data: Uint8Array) {
	shape(input, ['gameBytes', 'setupBytes']);
	const { gameBytes, setupBytes } = input;
	integer(gameBytes, 1, data.length - 1);
	integer(setupBytes, 1);
	check(setupBytes === data.length - gameBytes);
	const decoder = new TextDecoder('utf-8', { fatal: true });
	return new Map([
		['game.ts', decoder.decode(data.subarray(0, gameBytes))],
		['setup/setup.generated.ts', decoder.decode(data.subarray(gameBytes))]
	]);
}
