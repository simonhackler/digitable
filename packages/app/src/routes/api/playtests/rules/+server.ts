import { json } from '@sveltejs/kit';
import { decode, fail, readWire, rulesHandler } from '$lib/server/rules/request';
import { submission, submitPublication } from '$lib/server/rules/submissions';

const requestLimit = 4096;
export const POST = rulesHandler('submit', async (userId, { request }) => {
	if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? ''))
		fail(415, 'invalid_request');
	const key = request.headers.get('idempotency-key');
	if (!key || !/^[\w-]{16,128}$/.test(key)) fail(400, 'invalid_request');
	const body = await readWire(request, requestLimit, async (until) =>
		decode(await until(null, requestLimit), submission)
	);
	const submissionId = await submitPublication(userId, key, body);
	if (!submissionId)
		return json({ code: 'sync_pending' }, { status: 409, headers: { 'retry-after': '1' } });
	return json({ submissionId }, { status: 202 });
});
