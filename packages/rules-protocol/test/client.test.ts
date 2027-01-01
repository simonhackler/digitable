import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join, relative } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { job, JobError } from '../src/client';

const original = process.env.RULES_SOCKET_DIR;
let directory: string;
before(() => {
	// Keep the socket path short even in deeply nested CI checkouts.
	directory = mkdtempSync(join(relative(process.cwd(), import.meta.dirname), '.sockets-'));
	process.env.RULES_SOCKET_DIR = directory;
});
after(() => {
	if (original === undefined) delete process.env.RULES_SOCKET_DIR;
	else process.env.RULES_SOCKET_DIR = original;
	rmSync(directory, { recursive: true, force: true });
});

const bundle = Buffer.from([0, 0xff, 1, 2]);
const pins = {
	bundleDigest: createHash('sha256').update(bundle).digest('hex'),
	runnerDigest: 'a'.repeat(64)
};
const start = { table: {}, seed: '♥', numPlayers: 2 };
const image: Parameters<typeof job> = ['image', { width: 3, height: 4 }, bundle];
const move: Parameters<typeof job> = [
	'move',
	{ checkpoint: {}, submission: { revision: 17, seat: '1', action: { move: 'look', args: [] } } },
	bundle,
	pins
];

function frame(header: string, body: Buffer) {
	const prefix = Buffer.alloc(4);
	prefix.writeUInt32BE(Buffer.byteLength(header));
	return Buffer.concat([prefix, Buffer.from(header), body]);
}

function reply(requestId: string, body: Buffer, overrides: Record<string, unknown> = {}) {
	return frame(
		JSON.stringify({
			v: 1,
			requestId,
			status: 'ok',
			inputBytes: 0,
			attachmentBytes: body.length,
			...overrides
		}),
		body
	);
}

// Use a real Unix stream. Wait for write EOF before sending any bytes so
// a missing half-close, wrong socket or extra request data fails the test.
async function exchange(
	role: 'play' | 'publish',
	call: Parameters<typeof job>,
	respond: (requestId: string, socket: Socket) => void | Promise<void>
) {
	const server = createServer({ allowHalfOpen: true });
	server.listen(join(directory, `${role}.sock`));
	await once(server, 'listening');
	let socket: Socket | undefined;
	try {
		const connection = once(server, 'connection');
		const result = job(...call).catch((error: unknown) => error);
		const connected = await Promise.race([connection, result]);
		assert.ok(Array.isArray(connected), 'client failed before connecting to the expected socket');
		const peer: Socket = connected[0];
		socket = peer;
		const chunks: Buffer[] = [];
		peer.on('data', (chunk) => chunks.push(chunk));
		await once(peer, 'end');
		const request = Buffer.concat(chunks);
		const end = 4 + request.readUInt32BE();
		const header = JSON.parse(request.subarray(4, end).toString());
		const [op, input, attachment, options] = call;
		const payload = Buffer.from(JSON.stringify(input));
		assert.match(header.requestId, /^[0-9a-f]{32}$/);
		assert.deepEqual(header, {
			v: 1,
			requestId: header.requestId,
			op,
			inputBytes: payload.length,
			attachmentBytes: attachment.length,
			...(options?.runnerDigest ? pins : {})
		});
		assert.deepEqual(request.subarray(end), Buffer.concat([payload, attachment]));
		await respond(header.requestId, peer);
		const outcome = await result;
		if (outcome instanceof Error) throw outcome;
		return outcome;
	} finally {
		socket?.destroy();
		server.close();
	}
}

function failure(code: JobError['code']) {
	return (error: unknown) =>
		error instanceof JobError && error.code === code && error.message === code;
}

describe('one job per connection', () => {
	test('routes all operations and accepts fragmented binary and JSON replies', async () => {
		const ids = new Set<string>();
		const calls: [Parameters<typeof job>, 'play' | 'publish'][] = [
			[['build', { gameBytes: 3, setupBytes: 1 }, Buffer.from('♥x')], 'publish'],
			[image, 'publish'],
			[['preflight', start, bundle, pins], 'publish'],
			[['initialize', start, bundle, pins], 'play'],
			[move, 'play'],
			[['restore', { checkpoint: {} }, bundle, pins], 'play']
		];
		for (const [call, role] of calls) {
			const [op] = call;
			const binary = op === 'image' || op === 'build';
			const body = binary
				? bundle
				: Buffer.from(op === 'move' ? 'null' : '{"checkpoint":{},"seats":{}}');
			const result = await exchange(role, call, async (id, socket) => {
				ids.add(id);
				const message = reply(
					id,
					body,
					binary ? {} : { inputBytes: body.length, attachmentBytes: 0 }
				);
				socket.write(message.subarray(0, 1));
				await setImmediate();
				socket.write(message.subarray(1, 10));
				await setImmediate();
				socket.write(message.subarray(10, -1));
				await setImmediate();
				socket.end(message.subarray(-1));
			});
			assert.deepEqual(result, body);
		}
		assert.equal(ids.size, calls.length);
	});

	test('cancels a request while awaiting the reply', async () => {
		const controller = new AbortController();
		const call: Parameters<typeof job> = [
			'restore',
			{ checkpoint: {} },
			bundle,
			{ ...pins, signal: controller.signal }
		];
		await assert.rejects(
			exchange('play', call, () => controller.abort()),
			failure('unavailable')
		);
	});

	test('rejects invalid local inputs before connecting', async () => {
		await assert.rejects(
			job('initialize', start, bundle, { ...pins, bundleDigest: 'b'.repeat(64) }),
			failure('invalid')
		);
		await assert.rejects(job('restore', { checkpoint: {} }, bundle), failure('invalid'));
		await assert.rejects(job('image', { width: 2049, height: 2 }, bundle), failure('invalid'));
		await assert.rejects(
			job('image', image[1], Buffer.alloc(4 * 1024 * 1024 + 1)),
			failure('limit')
		);
		for (const input of [
			{ gameBytes: 1, setupBytes: 1 },
			{ gameBytes: 0, setupBytes: 3 },
			{ gameBytes: 1, setupBytes: 2, path: 'game.ts' }
		]) {
			await assert.rejects(job('build', input, Buffer.from('abc')), failure('invalid'));
		}
		await assert.rejects(
			job('build', { gameBytes: 1, setupBytes: 2 }, Buffer.from('♥')),
			failure('invalid')
		);
	});
});

const empty = Buffer.alloc(0);
const malformed: Record<string, (id: string) => Buffer> = {
	'truncated prefix': () => Buffer.from([0, 0, 0]),
	'zero length header': () => Buffer.alloc(4),
	'oversized header': () => Buffer.from([0, 0, 16, 1]),
	'truncated header': (id) => reply(id, bundle).subarray(0, 12),
	'duplicate header key': (id) =>
		frame(
			`{"v":1,"\\u0076":1,"requestId":"${id}","status":"ok","inputBytes":0,"attachmentBytes":4}`,
			bundle
		),
	'unknown header key': (id) => reply(id, bundle, { extra: 'unexpected' }),
	'wrong version': (id) => reply(id, bundle, { v: 2 }),
	'foreign request ID': (id) =>
		reply(
			id.replace(/^./, (c) => (c === '0' ? '1' : '0')),
			bundle
		),
	'unknown error status': (id) => reply(id, empty, { status: 'private worker error' }),
	'body on error': (id) => reply(id, bundle, { status: 'busy' }),
	'empty success': (id) => reply(id, empty),
	'JSON for image': (id) => reply(id, bundle, { inputBytes: bundle.length, attachmentBytes: 0 }),
	'negative length': (id) => reply(id, empty, { attachmentBytes: -1 }),
	'fractional length': (id) => reply(id, empty, { attachmentBytes: 1.5 }),
	'oversized attachment': (id) => reply(id, empty, { attachmentBytes: 4 * 1024 * 1024 + 1 }),
	'truncated body': (id) => reply(id, bundle).subarray(0, -1),
	'trailing bytes': (id) => Buffer.concat([reply(id, bundle), Buffer.from([0])]),
	'second frame': (id) => Buffer.concat([reply(id, bundle), reply(id, bundle)])
};

describe('broker replies', () => {
	test('rejects an oversized execution length without waiting for the body or EOF', async () => {
		await assert.rejects(
			exchange('play', move, (id, socket) => {
				socket.write(reply(id, empty, { inputBytes: 2 * 1024 * 1024 + 1 }));
			}),
			failure('invalid')
		);
	});

	test('waits for EOF even after the declared payload has arrived', async () => {
		await assert.rejects(
			exchange('play', move, async (id, socket) => {
				socket.write(reply(id, Buffer.from('null'), { inputBytes: 4, attachmentBytes: 0 }));
				await setImmediate();
				socket.end('!');
			}),
			failure('invalid')
		);
	});

	for (const [name, message] of Object.entries(malformed)) {
		test(`rejects ${name}`, async () => {
			await assert.rejects(
				exchange('publish', image, (id, socket) => {
					socket.end(message(id));
				}),
				failure('invalid')
			);
		});
	}

	for (const status of ['busy', 'invalid', 'unavailable', 'timeout', 'limit', 'crash'] as const) {
		test(`propagates bounded status ${status}`, async () => {
			await assert.rejects(
				exchange('play', move, (id, socket) => {
					socket.end(reply(id, empty, { status }));
				}),
				failure(status)
			);
		});
	}
});
