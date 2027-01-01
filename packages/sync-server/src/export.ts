import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Worker } from 'node:worker_threads';
import type { AutomergeUrl } from '@automerge/automerge-repo';
import { isCheckpointId, isProjectId, isPublicationDigest } from '@digitable/project/identifiers';

type ExportRequest = {
	userId: string;
	projectId: string;
	checkpointId: string;
	expectedDigest: string;
};
export type ExportInput = Omit<ExportRequest, 'userId'> & {
	historyUrl: AutomergeUrl;
	filename: string;
};
export type ExportResult = { status: number; body?: string };

function validRequest(value: unknown): value is ExportRequest {
	if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false;
	const data = value as Partial<ExportRequest>;
	return (
		typeof data.userId === 'string' &&
		/^[\w-]{1,128}$/.test(data.userId) &&
		isProjectId(data.projectId) &&
		isCheckpointId(data.checkpointId) &&
		isPublicationDigest(data.expectedDigest)
	);
}

// A worker deadline also bounds synchronous WASM decoding and validation.
async function run(input: ExportInput, signal: AbortSignal) {
	const url = new URL(
		import.meta.url.endsWith('.ts') ? './export-loader.ts' : './export-loader.js',
		import.meta.url
	);
	const worker = new Worker(url, {
		workerData: input,
		execArgv: [],
		resourceLimits: { maxOldGenerationSizeMb: 192 }
	});
	const result = Promise.withResolvers<ExportResult>();
	const cancel = () => result.resolve({ status: 503 });
	worker.once('error', cancel);
	worker.once('exit', cancel);
	worker.once('message', result.resolve);
	signal.addEventListener('abort', cancel, { once: true });
	if (signal.aborted) cancel();
	try {
		return await result.promise;
	} finally {
		signal.removeEventListener('abort', cancel);
		await worker.terminate();
	}
}

export function exportHandler(
	filename: string,
	token: string | undefined,
	ownedHistory: (projectId: string, userId: string) => Promise<AutomergeUrl | undefined>
) {
	let active = 0;
	return async (request: IncomingMessage, response: ServerResponse) => {
		function send(status: number, body?: string) {
			response
				.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
				.end(body);
		}
		if (request.method !== 'POST' || request.url !== '/internal/rules/export' || !token)
			return send(404);
		const supplied = Buffer.from(request.headers.authorization ?? '');
		const expected = Buffer.from(`Bearer ${token}`);
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
			return send(403);
		if (request.headers['content-encoding']) return send(415);
		if (active >= 2) return send(429);
		active++;
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
			if (!response.headersSent) send(503);
			if (!request.complete) request.destroy();
		}, 10_000);
		response.on('close', () => controller.abort());
		try {
			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				bytes += chunk.length;
				if (bytes > 4096) return send(413);
				chunks.push(chunk);
			}
			const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			if (!validRequest(data)) return send(400);
			const { projectId, userId, checkpointId, expectedDigest } = data;
			const historyUrl = await ownedHistory(projectId, userId);
			controller.signal.throwIfAborted();
			if (!historyUrl) return send(403);
			const result = await run(
				{ filename, historyUrl, projectId, checkpointId, expectedDigest },
				controller.signal
			);
			controller.signal.throwIfAborted();
			if (result.status === 200 && (await ownedHistory(projectId, userId)) !== historyUrl)
				return send(403);
			controller.signal.throwIfAborted();
			send(result.status, result.body);
		} catch (error) {
			if (!response.headersSent) send(error instanceof SyntaxError ? 400 : 503);
		} finally {
			clearTimeout(timer);
			active--;
		}
	};
}
