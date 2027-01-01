import { error, json } from '@sveltejs/kit';
import z from 'zod';
import { rulesHandler } from '$lib/server/rules/request';
import { status } from '$lib/server/rules/submissions';

export const GET = rulesHandler('status', async (userId, { params }) => {
	const id = z.uuid().safeParse(params.submissionId);
	if (!id.success) error(404, 'Not found');
	const result = await status(userId, id.data);
	if (!result) error(404, 'Not found');
	return json(result, { headers: { 'cache-control': 'private, no-store' } });
});
