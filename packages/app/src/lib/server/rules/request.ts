import { env } from '$env/dynamic/private';
import { isCheckpointId, isProjectId, isPublicationDigest } from '@digitable/project/identifiers';
import { parseJson } from '@digitable/rules-protocol';
import { error, isHttpError, type RequestEvent, type RequestHandler } from '@sveltejs/kit';
import { logWarn } from '../otel-log';
import type { PublicationErrorCode } from '$lib/playtests/publication-contract';
import z from 'zod';

export const digest = z.string().refine(isPublicationDigest);
export const checkpoint = {
	projectId: z.string().refine(isProjectId),
	checkpointId: z.string().refine(isCheckpointId),
	expectedDigest: digest
};

export function fail(status: number, code: PublicationErrorCode): never {
	const body = { message: code, code };
	error(status, body);
}

// Keep polling independent of upload/export capacity. The global minute budget
// also bounds the number of rate records even with many different accounts.
const limits = {
	artwork: { owner: 10, total: 120, concurrent: 4 },
	submit: { owner: 20, total: 240, concurrent: 4 },
	status: { owner: 120, total: 2400, concurrent: 32 }
};

export function rulesHandler(
	operation: keyof typeof limits,
	run: (userId: string, event: RequestEvent) => Promise<Response>
): RequestHandler {
	const limit = limits[operation];
	const counts = new Map<string, number>();
	const active = new Map<string, number>();
	let reset = 0;
	let total = 0;
	let concurrent = 0;
	return async (event) => {
		if (env.RULES_ENABLED !== '1') fail(404, 'unavailable');
		const userId = event.locals.user?.id;
		if (!userId) fail(401, 'forbidden');
		const headers = event.request.headers;
		const origin = headers.get('origin');
		if ((operation !== 'status' || origin !== null) && origin !== event.url.origin)
			fail(403, 'forbidden');
		if (headers.get('sec-fetch-site') === 'cross-site') fail(403, 'forbidden');
		if (headers.has('content-encoding')) fail(415, 'invalid_request');

		const now = Date.now();
		if (now >= reset) {
			reset = now + 60_000;
			counts.clear();
			total = 0;
		}
		const count = counts.get(userId) ?? 0;
		const pending = active.get(userId) ?? 0;
		if (
			total >= limit.total ||
			count >= limit.owner ||
			concurrent >= limit.concurrent ||
			pending >= 2
		)
			fail(429, 'busy');
		total++;
		counts.set(userId, count + 1);
		concurrent++;
		active.set(userId, pending + 1);
		try {
			return await run(userId, event);
		} catch (cause) {
			if (isHttpError(cause)) throw cause;
			// A database exception can contain serialized private job parameters.
			logWarn('rules request unavailable', { operation });
			fail(503, 'unavailable');
		} finally {
			concurrent--;
			const remaining = active.get(userId)! - 1;
			if (remaining) active.set(userId, remaining);
			else active.delete(userId);
		}
	};
}

export function decode<T>(bytes: Uint8Array, schema: z.ZodType<T>, status: 400 | 502 = 400) {
	try {
		return schema.parse(parseJson(bytes, bytes.length));
	} catch {
		fail(status, status === 400 ? 'invalid_request' : 'unavailable');
	}
}

type ReadUntil = (delimiter: string | null, max: number, allowEOF?: boolean) => Promise<Buffer>;

// Scan only newly arrived bytes plus a possible split delimiter. Returned slices
// share the growing buffer, so tiny chunks cannot create an unbounded chunk list.
export async function readWire<T>(
	source: Request | Response,
	limit: number,
	consume: (until: ReadUntil) => Promise<T>,
	deadline = AbortSignal.timeout(30_000)
) {
	const length = source.headers.get('content-length');
	if (length !== null && Number(length) > limit) fail(413, 'limit');
	if (!source.body) fail(400, 'invalid_request');
	const reader = source.body.getReader();
	const cancel = () => void reader.cancel().catch(() => {});
	deadline.addEventListener('abort', cancel, { once: true });
	let bytes = Buffer.alloc(Math.min(limit, 16 * 1024));
	let size = 0;
	let start = 0;
	const until: ReadUntil = async (delimiter, max, allowEOF = false) => {
		let scan = start;
		for (;;) {
			const end = delimiter ? bytes.subarray(0, size).indexOf(delimiter, scan) : -1;
			if (end >= 0 && delimiter) {
				if (end - start > max) fail(413, 'limit');
				const value = bytes.subarray(start, end);
				start = end + delimiter.length;
				return value;
			}
			// A partial delimiter at the end might still belong to the next part.
			scan = delimiter ? Math.max(start, size - delimiter.length + 1) : size;
			if (scan - start > max) fail(413, 'limit');
			const chunk = await reader.read();
			if (deadline.aborted) fail(408, 'timeout');
			if (chunk.done) {
				if (size - start > max) fail(413, 'limit');
				if ((delimiter && !allowEOF) || (length !== null && size !== Number(length)))
					fail(400, 'invalid_request');
				const value = bytes.subarray(start, size);
				start = size;
				return value;
			}
			const next = size + chunk.value.byteLength;
			if (next > limit) fail(413, 'limit');
			if (next > bytes.length) {
				const larger = Buffer.alloc(Math.min(limit, Math.max(next, bytes.length * 2)));
				bytes.copy(larger, 0, 0, size);
				bytes = larger;
			}
			bytes.set(chunk.value, size);
			size = next;
		}
	};
	try {
		return await consume(until);
	} finally {
		deadline.removeEventListener('abort', cancel);
		reader.releaseLock();
	}
}
