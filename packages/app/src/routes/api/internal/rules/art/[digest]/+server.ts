import { timingSafeEqual } from 'node:crypto';
import { error, type RequestHandler } from '@sveltejs/kit';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { manifestFields, verifyManifest } from '@svg-table/db/rules';
import { rulesPublications } from '@svg-table/db/schema';
import { readObject } from '$lib/server/rules-store';

let pending = 0;
export const GET: RequestHandler = async ({ params, url, request }) => {
	const token = process.env.RULES_INTERNAL_TOKEN;
	if (process.env.RULES_ENABLED !== '1' || !token) error(404);
	const actual = Buffer.from(request.headers.get('authorization') ?? '');
	const expected = Buffer.from(`Bearer ${token}`);
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) error(401);
	const id = url.searchParams.get('publicationId');
	const digest = params.digest;
	if (
		!digest ||
		!/^[0-9a-f]{64}$/.test(digest) ||
		!id ||
		url.searchParams.size !== 1 ||
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
	)
		error(400);
	if (pending >= 8) error(503);
	pending++;
	try {
		const [row] = await db
			.select(manifestFields)
			.from(rulesPublications)
			.where(and(eq(rulesPublications.id, id), isNull(rulesPublications.revokedAt)));
		if (!row) error(404);
		const { images } = verifyManifest(row);
		if (!Object.hasOwn(images, digest)) error(404);
		const bytes = await readObject('art', digest, request.signal).catch(() => error(503));
		if (bytes.byteLength !== images[digest].size) error(503);
		return new Response(new Uint8Array(bytes), {
			headers: {
				'content-type': 'image/webp',
				'content-length': String(bytes.byteLength),
				'cache-control': 'private, no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	} finally {
		pending--;
	}
};
