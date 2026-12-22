import { dev } from '$app/environment';
import { resolve } from '$app/paths';
import { auth } from '$lib/server/auth';
import { recordCurrentPolicyAcceptances } from '@svg-table/db/policies';
import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (dev && process.env.DEVENV_STATE && process.env.DEV_AUTO_LOGIN !== 'false') {
		if (!locals.user) {
			const { demoUsers } = await import('@svg-table/auth/demo-users');
			const { email, password } = demoUsers[url.searchParams.get('player') === '2' ? 1 : 0];
			const { user } = await auth.api.signInEmail({ body: { email, password } });
			await recordCurrentPolicyAcceptances({ userId: user.id });
		}

		const playtestId = url.searchParams.get('playtest');
		if (playtestId && /^[a-f0-9-]+$/.test(playtestId)) {
			redirect(303, resolve('/playtests/[playtestId]', { playtestId }));
		}
	}

	redirect(307, resolve('/games'));
};
