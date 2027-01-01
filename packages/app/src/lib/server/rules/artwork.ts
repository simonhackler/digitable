import { and, count, eq, gt, isNull, sql } from 'drizzle-orm';
import { job, JobError } from '@digitable/rules-protocol/client';
import type { RulesSetup } from '@svg-table/table/rules';
import { db } from '@svg-table/db/client';
import { manifestFields, sha256, verifyManifest } from '@svg-table/db/rules';
import {
	rulesArtwork,
	rulesPublications,
	type Raster,
	type StagedSlot
} from '@svg-table/db/schema';
import { assertPublisher, countIf, type Transaction } from './access';
import { readObject, writeObject } from './artifacts';
import type { PublicationInput } from './input';
import { artworkLimits, slotKey, type ArtworkReference } from '$lib/playtests/publication-contract';
import { isPublicationDigest } from '@digitable/project/identifiers';
import { fail } from './request';
import type { PublicationCapture } from '$lib/collaboration';

type ArtworkUpload = {
	pin: Omit<PublicationCapture, 'snapshot'>;
	entries: ArtworkReference[];
	parts: Map<string, Uint8Array>;
	references: Set<string>;
};

export function artworkFor(
	owner: string,
	pin: ArtworkUpload['pin'] & { artworkId: string | null }
) {
	return and(
		eq(rulesArtwork.id, pin.artworkId!),
		eq(rulesArtwork.ownerId, owner),
		eq(rulesArtwork.projectId, pin.projectId),
		eq(rulesArtwork.checkpointId, pin.checkpointId),
		eq(rulesArtwork.expectedDigest, pin.expectedDigest)
	);
}

export async function reusable(
	projectId: string,
	digests: string[],
	tx: Transaction | typeof db = db
) {
	const images = new Map<string, Raster>();
	if (!digests.length) return images;
	if (digests.length > artworkLimits.images || !digests.every(isPublicationDigest))
		fail(400, 'invalid_artwork');
	// Pick one eligible source per digest, then lock and verify those publications.
	// A common background can occur in arbitrarily many older editions.
	const rows = await tx
		.select(manifestFields)
		.from(rulesPublications)
		.where(
			and(
				eq(rulesPublications.projectId, projectId),
				isNull(rulesPublications.revokedAt),
				sql`${rulesPublications.id} in (
					select (
						select p.id from ${rulesPublications} p
						where p.project_id = ${projectId} and p.revoked_at is null
							and p.manifest->>'runnerDigest' = ${process.env.RULES_RUNNER_DIGEST}
							and p.manifest->>'builderDigest' = ${process.env.RULES_BUILDER_DIGEST}
							and p.manifest->>'version' = '1'
							and p.manifest->>'protocol' = '1'
							and p.manifest->>'checkpoint' = '1'
							and p.manifest->'images'->wanted.digest is not null
						limit 1
					) from unnest(${sql.param(digests)}::text[]) as wanted(digest)
				)`
			)
		)
		.for('share');
	for (const row of rows) {
		const manifest = verifyManifest(row);
		for (const digest of digests) {
			if (Object.hasOwn(manifest.images, digest)) images.set(digest, manifest.images[digest]);
		}
	}
	if (images.size !== digests.length) fail(403, 'reuse_expired');
	return images;
}

export async function checkArtworkCapacity(
	userId: string,
	projectId: string,
	tx: Transaction | typeof db = db
) {
	await assertPublisher(userId, projectId, tx);
	const [usage] = await tx
		.select({ total: count(), owner: countIf(eq(rulesArtwork.ownerId, userId)) })
		.from(rulesArtwork)
		.where(gt(rulesArtwork.createdAt, sql`now() - interval '1 hour'`));
	if (usage.owner >= 20 || usage.total >= 128) fail(429, 'busy');
}

export async function stage(userId: string, { pin, entries, parts, references }: ArtworkUpload) {
	const reused = await reusable(pin.projectId, [...references]);
	const uploads = new Map<string, { digest: string; size: number }>();
	for (const [part, bytes] of parts) {
		uploads.set(part, { digest: sha256(bytes), size: bytes.byteLength });
	}
	const slots: StagedSlot[] = entries.map((entry) => {
		const { cardId, side } = entry;
		if ('part' in entry) return { cardId, side, ...uploads.get(entry.part)! };
		const reuse = reused.get(entry.digest)!;
		return { ...entry, size: reuse.size, reuse };
	});
	// Reserve an opaque ID and charge failed writes too. The ID is only
	// disclosed after every part has been read back and verified.
	const id = await db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(711402, 1)`);
		await checkArtworkCapacity(userId, pin.projectId, tx);
		const [row] = await tx
			.insert(rulesArtwork)
			.values({ ownerId: userId, ...pin, slots })
			.returning({ id: rulesArtwork.id });
		return row.id;
	});
	const signal = AbortSignal.timeout(60_000);
	for (const bytes of parts.values()) await writeObject('stage', bytes, signal);
	return id;
}

// Match each independently derived slot exactly once. A shared upload is
// decoded once and must agree on dimensions everywhere it is used.
export function bindArtwork(input: PublicationInput, slots: StagedSlot[]) {
	const available = new Map(slots.map((slot) => [slotKey(slot), slot]));
	if (available.size !== slots.length || slots.length !== input.entries.length)
		fail(400, 'invalid_artwork');
	const images = new Map<string, Raster>();
	let pixels = 0;
	let size = 0;
	return input.entries.map((entry) => {
		const key = slotKey(entry);
		const slot = available.get(key);
		available.delete(key);
		if (!slot) fail(400, 'invalid_artwork');
		const { width, height } = entry;
		if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 2048))
			fail(400, 'invalid_artwork');
		const image = `${slot.reuse ? 'art' : 'stage'}/${slot.digest}`;
		const previous = images.get(image);
		const expected = previous ?? slot.reuse;
		if (
			expected &&
			(expected.width !== width || expected.height !== height || expected.size !== slot.size)
		)
			fail(400, 'invalid_artwork');
		if (!previous) {
			images.set(image, { width, height, size: slot.size });
			pixels += width * height;
			size += slot.size;
			if (
				images.size > artworkLimits.images ||
				pixels > artworkLimits.pixels ||
				size > artworkLimits.totalBytes
			)
				fail(413, 'limit');
		}
		return { ...entry, ...slot, image };
	});
}

export async function normalize(input: PublicationInput, slots: StagedSlot[], signal: AbortSignal) {
	const bound = bindArtwork(input, slots);
	const normalized = new Map<string, string>();
	const images: Record<string, Raster> = {};
	const art: RulesSetup['art'] = Object.create(null);
	let total = 0;
	let background: string | null = null;
	for (const slot of bound) {
		signal.throwIfAborted();
		const { image, width, height, side, cardId } = slot;
		if (!normalized.has(image)) {
			const bytes = await readObject(slot.reuse ? 'art' : 'stage', slot.digest, signal);
			if (bytes.byteLength !== slot.size) throw new JobError('invalid');
			const raster = slot.reuse ? bytes : await job('image', { width, height }, bytes, { signal });
			const digest = sha256(raster);
			if (!images[digest]) {
				total += raster.byteLength;
				if (total > artworkLimits.totalBytes) throw new JobError('limit');
				if (!slot.reuse) await writeObject('art', raster, signal);
				images[digest] = { width, height, size: raster.byteLength };
			}
			if (images[digest].width !== width || images[digest].height !== height)
				throw new JobError('invalid');
			normalized.set(image, digest);
		}
		const digest = normalized.get(image)!;
		if (side === 'background') {
			background = digest;
			continue;
		}
		if (!cardId || !slot.cardWidth || !slot.cardHeight) throw new JobError('invalid');
		const card = (art[cardId] ??= {
			width: slot.cardWidth,
			height: slot.cardHeight,
			front: '',
			back: ''
		});
		card[side] = digest;
	}
	for (const card of Object.values(art)) {
		if (!card.front || !card.back) throw new JobError('invalid');
	}
	return { art, images, background };
}
