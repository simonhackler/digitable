import { createHash, randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { check, frameBytes, measureJson, parseJson } from './json';
import { id, integer, list, record, shape, text } from './schema';

const headerBytes = 4096;
const artifactBytes = 4 * 1024 * 1024;
const digest = /^[0-9a-f]{64}$/;
const statuses = ['ok', 'busy', 'invalid', 'unavailable', 'timeout', 'limit', 'crash'] as const;
type Status = (typeof statuses)[number];
type Operation = 'build' | 'image' | 'preflight' | 'initialize' | 'move' | 'restore';
type Options = { bundleDigest?: string; runnerDigest?: string; signal?: AbortSignal };

export class JobError extends Error {
	constructor(readonly code: Exclude<Status, 'ok'>) {
		super(code);
		this.name = 'JobError';
	}
}

function sources(input: unknown, attachment: Uint8Array) {
	shape(input, ['files']);
	list(input.files, 128);
	const seen = new Set<string>();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let offset = 0;
	for (const file of input.files) {
		shape(file, ['path', 'bytes']);
		const { path, bytes } = file;
		check(typeof path === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path));
		check(
			!seen.has(path) && path.split('/').every((part) => part && part !== '.' && part !== '..')
		);
		seen.add(path);
		integer(bytes, 1, attachment.byteLength - offset);
		decoder.decode(attachment.subarray(offset, offset + bytes));
		offset += bytes;
	}
	check(offset === attachment.byteLength && seen.has('game.ts'));
}

function request(
	op: Operation,
	input: unknown,
	attachment: Uint8Array,
	{ bundleDigest, runnerDigest }: Options,
	requestId: string
) {
	check(attachment instanceof Uint8Array && attachment.byteLength > 0);
	if (attachment.byteLength > (op === 'build' ? frameBytes : artifactBytes))
		throw new JobError('limit');
	const binary = op === 'build' || op === 'image';
	const limit = op === 'build' ? 64 * 1024 : op === 'image' ? 1024 : frameBytes;
	const payload = Buffer.from(measureJson(input, limit).text);
	if (binary) {
		check(bundleDigest === undefined && runnerDigest === undefined);
		if (op === 'build') sources(input, attachment);
		if (op === 'image') {
			shape(input, ['width', 'height']);
			integer(input.width, 1, 2048);
			integer(input.height, 1, 2048);
		}
	} else {
		check(typeof bundleDigest === 'string' && digest.test(bundleDigest));
		check(typeof runnerDigest === 'string' && digest.test(runnerDigest));
		check(createHash('sha256').update(attachment).digest('hex') === bundleDigest);
		if (op === 'initialize' || op === 'preflight') {
			shape(input, ['table', 'numPlayers', 'seed']);
			record(input.table);
			integer(input.numPlayers, 1, 20);
			if (typeof input.seed !== 'number') text(input.seed);
		} else {
			check(op === 'move' || op === 'restore');
			shape(input, op === 'move' ? ['checkpoint', 'submission'] : ['checkpoint']);
			record(input.checkpoint);
			if (op === 'move') {
				const { submission } = input;
				shape(submission, ['revision', 'seat', 'action']);
				integer(submission.revision);
				id(submission.seat);
				shape(submission.action, ['move', 'args']);
				id(submission.action.move);
				list(submission.action.args, 1);
			}
		}
		measureJson({ v: 1, op: op === 'preflight' ? 'initialize' : op, input });
	}
	const header = Buffer.from(
		JSON.stringify({
			v: 1,
			requestId,
			op,
			inputBytes: payload.length,
			attachmentBytes: attachment.byteLength,
			bundleDigest,
			runnerDigest
		})
	);
	check(header.length <= headerBytes);
	const prefix = Buffer.alloc(4);
	prefix.writeUInt32BE(header.length);
	return { binary, frame: Buffer.concat([prefix, header, payload, attachment]) };
}

// Keep one bounded destination for the current field, even when the peer
// sends a byte at a time. No body allocation until the whole header passes.
async function reply(socket: Socket, requestId: string, binary: boolean) {
	let field: 'prefix' | 'header' | 'body' = 'prefix';
	let buffer = Buffer.alloc(4);
	let offset = 0;
	let status: Status = 'invalid';
	for await (const chunk of socket) {
		let start = 0;
		while (start < chunk.length) {
			check(offset < buffer.length);
			const n = chunk.copy(buffer, offset, start);
			start += n;
			offset += n;
			if (offset !== buffer.length || field === 'body') continue;
			offset = 0;
			if (field === 'prefix') {
				const length = buffer.readUInt32BE();
				integer(length, 1, headerBytes);
				buffer = Buffer.alloc(length);
				field = 'header';
				continue;
			}
			const header = parseJson(buffer, headerBytes);
			shape(header, ['v', 'requestId', 'status', 'inputBytes', 'attachmentBytes']);
			check(header.v === 1 && header.requestId === requestId);
			check(statuses.some((s) => s === header.status));
			status = header.status as Status;
			const json = status === 'ok' && !binary;
			const file = status === 'ok' && binary;
			integer(header.inputBytes, json ? 1 : 0, json ? frameBytes : 0);
			integer(header.attachmentBytes, file ? 1 : 0, file ? artifactBytes : 0);
			buffer = Buffer.alloc(header.inputBytes + header.attachmentBytes);
			field = 'body';
		}
	}
	check(field === 'body' && offset === buffer.length);
	if (status !== 'ok') throw new JobError(status);
	return buffer;
}

export async function job(
	op: Operation,
	input: unknown,
	attachment: Uint8Array,
	options: Options = {}
): Promise<Uint8Array> {
	const { signal } = options;
	if (signal?.aborted) throw new JobError('unavailable');
	const requestId = randomBytes(16).toString('hex');
	let message;
	try {
		message = request(op, input, attachment, options, requestId);
	} catch (error) {
		throw error instanceof JobError ? error : new JobError('invalid');
	}
	const service = message.binary || op === 'preflight' ? 'publish.sock' : 'play.sock';
	const path = join(process.env.RULES_SOCKET_DIR ?? '/run/digitable-rules', service);
	// The broker allows two seconds each for reading and writing, independently
	// of the supervisor's execution deadline. Never reset on progress.
	const duration = (op === 'build' ? 30_000 : op === 'move' ? 1000 : 5000) + 4000;
	let socket: Socket;
	try {
		socket = createConnection({ path, allowHalfOpen: true });
	} catch {
		throw new JobError('unavailable');
	}
	const abort = () => socket.destroy(new JobError('unavailable'));
	const deadline = setTimeout(() => socket.destroy(new JobError('timeout')), duration);
	signal?.addEventListener('abort', abort, { once: true });
	try {
		socket.end(message.frame);
		return await reply(socket, requestId, message.binary);
	} catch (error) {
		if (error instanceof JobError) throw error;
		throw new JobError(error instanceof Error && 'code' in error ? 'unavailable' : 'invalid');
	} finally {
		clearTimeout(deadline);
		signal?.removeEventListener('abort', abort);
		socket.destroy();
	}
}
