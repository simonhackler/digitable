import { error } from '@sveltejs/kit';

export function GET({ locals }) {
	if (!locals.user || !locals.session) error(401, 'Not authenticated');
	return new Response(null, {
		status: 204,
		headers: { 'X-Sync-Session': locals.session.id, 'Cache-Control': 'no-store' }
	});
}
