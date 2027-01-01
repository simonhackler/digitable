import { error } from '@sveltejs/kit';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { manifestFields, verifyManifest } from '@svg-table/db/rules';
import { privateRoomMembers, privateRooms, rulesPublications } from '@svg-table/db/schema';
import { isPublicationDigest } from '@digitable/project/identifiers';
import { hasPlaytestAccess } from '$lib/server/playtest-access';
import { readObject } from '$lib/server/rules/artifacts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals, cookies, request }) => {
	if (process.env.RULES_ENABLED !== '1') error(404);
	if (!locals.user) error(401);
	const { playtestId, digest } = params;
	if (!isPublicationDigest(digest)) error(404);

	const [room] = await db
		.select({
			...manifestFields,
			privateRoomId: privateRooms.id,
			passwordHash: privateRooms.passwordHash
		})
		.from(privateRooms)
		.innerJoin(privateRoomMembers, eq(privateRoomMembers.privateRoomId, privateRooms.id))
		.innerJoin(rulesPublications, eq(rulesPublications.id, privateRooms.publicationId))
		.where(
			and(
				eq(privateRooms.inviteCode, playtestId),
				eq(privateRoomMembers.userId, locals.user.id),
				eq(privateRoomMembers.status, 'active'),
				isNull(rulesPublications.revokedAt)
			)
		);
	if (!room || !hasPlaytestAccess({ cookies, playtestId, ...room })) error(404);
	const { images } = verifyManifest(room);
	if (!Object.hasOwn(images, digest)) error(404);
	const bytes = await readObject('art', digest, request.signal).catch(() => error(503));
	if (bytes.byteLength !== images[digest].size) error(503);
	return new Response(new Uint8Array(bytes), {
		headers: {
			'content-type': 'image/webp',
			'cache-control': 'private, max-age=31536000, immutable',
			'x-content-type-options': 'nosniff'
		}
	});
};
