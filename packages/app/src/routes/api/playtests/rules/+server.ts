import { env } from '$env/dynamic/private';
import { publicationLimits } from '@digitable/project';
import { error, isHttpError, json } from '@sveltejs/kit';
import z from 'zod';
import { materialize } from '$lib/server/rules-input';
import { checkpoint, decode, readWire, rulesHandler } from '$lib/server/rules-request';
import { assertPublisher, enqueue, existing } from '$lib/server/rules-store';

const requestLimit = 4096;
const exportLimit = publicationLimits.wire;
const submission = z.strictObject({
	...checkpoint,
	artworkId: z.uuid(),
	password: z.string().optional()
});
const archiveSchema = z.strictObject({
	pin: z.unknown(),
	projectName: z.string().min(1),
	files: z.array(z.strictObject({ path: z.string(), contentBase64: z.string() })).max(513)
});

async function exportCheckpoint(userId: string, body: z.infer<typeof submission>) {
	if (!env.RULES_SYNC_URL || !env.RULES_INTERNAL_TOKEN) error(503, 'unavailable');
	const { projectId, checkpointId, expectedDigest } = body;
	const response = await fetch(`${env.RULES_SYNC_URL}/internal/rules/export`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${env.RULES_INTERNAL_TOKEN}`,
			'content-type': 'application/json',
			'accept-encoding': 'identity'
		},
		body: JSON.stringify({ userId, projectId, checkpointId, expectedDigest }),
		redirect: 'error',
		signal: AbortSignal.timeout(15_000)
	}).catch(() => error(503, 'unavailable'));
	try {
		if (response.status === 409) return undefined;
		if (response.status === 403) error(403, 'Project unavailable');
		if (response.status === 413) error(413, 'Checkpoint too large');
		if (response.status === 429) error(429, 'busy');
		if (response.status === 422) error(422, 'invalid_source');
		if (response.status !== 200 || response.headers.has('content-encoding'))
			error(503, 'unavailable');
		return await readWire(response, exportLimit, async (until) =>
			decode(await until(null, exportLimit), archiveSchema, 502)
		);
	} catch (cause) {
		if (isHttpError(cause)) throw cause;
		error(503, 'unavailable');
	} finally {
		await response.body?.cancel().catch(() => {});
	}
}

export const POST = rulesHandler('submit', async (userId, { request }) => {
	if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? ''))
		error(415, 'Expected application/json');
	const key = request.headers.get('idempotency-key');
	if (!key || !/^[\w-]{16,128}$/.test(key)) error(400, 'Invalid Idempotency-Key');
	const body = await readWire(request, requestLimit, async (until) =>
		decode(await until(null, requestLimit), submission)
	);
	await assertPublisher(userId, body.projectId);
	const prior = await existing(userId, key, body);
	if (prior) return json({ submissionId: prior }, { status: 202 });

	const archive = await exportCheckpoint(userId, body);
	if (!archive)
		return json({ code: 'sync_pending' }, { status: 409, headers: { 'retry-after': '1' } });
	const input = await materialize(archive.projectName, archive.files).catch((cause: unknown) => {
		if (
			isHttpError(cause, 413) ||
			(cause instanceof Error &&
				/ exceeds? (?:the publication limits|2 MiB|64 KiB)\.$/.test(cause.message))
		)
			error(413, 'Checkpoint too large');
		error(422, 'invalid_source');
	});
	const submissionId = await enqueue(userId, key, body, archive, input);
	return json({ submissionId }, { status: 202 });
});
