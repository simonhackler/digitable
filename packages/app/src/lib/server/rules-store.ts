import { createHmac } from 'node:crypto';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { error } from '@sveltejs/kit';
import { and, count, eq, gt, inArray, isNull, lt, not, notExists, sql } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { hashPassword } from '@svg-table/db/private-rooms';
import { publicationLimits } from '@digitable/project';
import { manifestFields, sha256, verifyManifest } from '@svg-table/db/rules';
import {
	privateRooms,
	projects,
	rulesArtwork,
	rulesObjects,
	rulesPublications,
	rulesSubmissions as jobs,
	type Raster,
	type StagedSlot
} from '@svg-table/db/schema';
import type { ArtworkSlot } from '$lib/playtests/rules-publication';
import type { materialize } from './rules-input';
import { ensureBucketOnce, getS3Config, type PlaytestMetadata } from './playtest-storage';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Pin = { projectId: string; checkpointId: string; expectedDigest: string };
type Manifest = Pin & { entries: (ArtworkSlot & { part?: string; digest?: string })[] };
type Request = Pin & { artworkId: string; password?: string };
type Archive = {
	pin: unknown;
	projectName: string;
	files: { path: string; contentBase64: string }[];
};
export type Input = Awaited<ReturnType<typeof materialize>>;
export type ArchivedInput = Archive & { input: Input };
type Kind = 'stage' | 'archive' | 'art';
const mib = 1024 ** 2;
const limit = { stage: 4 * mib, archive: publicationLimits.archive, art: 4 * mib };
const maxImages = 256;
const digestPattern = /^[a-f0-9]{64}$/;
const active = inArray(jobs.state, ['queued', 'building', 'checking']);
const slotKey = ({ side, cardId }: ArtworkSlot) => JSON.stringify([side, cardId]);

export async function assertPublisher(
	userId: string,
	projectId: string,
	tx: Transaction | typeof db = db
) {
	if (process.env.RULES_ENABLED !== '1') error(503, 'Rules publishing disabled.');
	// Match the checkpoint exporter. Hold a share lock through admission /
	// commit so disabling sharing cannot race either decision.
	const [project] = await tx
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(eq(projects.id, projectId), eq(projects.ownerId, userId), isNull(projects.disabledAt))
		)
		.for('share');
	if (!project) error(403, 'Publish access denied.');
}

export function objectKey(kind: Kind, digest: string) {
	if (!digestPattern.test(digest)) throw new Error('Invalid artifact digest');
	return `rules/v1/${kind}/${digest}`;
}

let storage: ReturnType<typeof getS3Config> | undefined;
export async function readObject(kind: Kind, digest: string, signal: AbortSignal) {
	const { bucket, client } = (storage ??= getS3Config());
	const key = objectKey(kind, digest);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
	const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
		abortSignal: deadline
	});
	const size = result.ContentLength;
	const stream = result.Body?.transformToWebStream().getReader();
	if (!stream) throw new Error('Missing artifact');
	const cancel = () => void stream.cancel().catch(() => {});
	deadline.addEventListener('abort', cancel, { once: true });
	try {
		if (!size || size > limit[kind]) throw new Error('Invalid artifact size');
		const bytes = Buffer.alloc(size);
		let offset = 0;
		for (;;) {
			deadline.throwIfAborted();
			const chunk = await stream.read();
			if (chunk.done) break;
			bytes.set(chunk.value, offset);
			offset += chunk.value.byteLength;
		}
		deadline.throwIfAborted();
		if (offset !== size || sha256(bytes) !== digest) throw new Error('Corrupt artifact');
		return bytes;
	} finally {
		deadline.removeEventListener('abort', cancel);
		cancel();
	}
}

export async function writeObject(kind: Kind, bytes: Uint8Array, signal: AbortSignal) {
	if (!bytes.byteLength || bytes.byteLength > limit[kind]) error(413, 'Invalid artifact size.');
	const digest = sha256(bytes);
	const key = objectKey(kind, digest);
	// Staging lives 2h, jobs at most 30m. A fresh reservation always
	// outlives both. Row locking serializes re-use with an in-flight GC.
	const expiry = sql`clock_timestamp() + interval '4 hours'`;
	await db
		.insert(rulesObjects)
		.values({ key, expiresAt: expiry })
		.onConflictDoUpdate({
			target: rulesObjects.key,
			set: { expiresAt: expiry },
			setWhere: sql`${rulesObjects.expiresAt} is not null`
		});
	await ensureBucketOnce();
	const { bucket, client } = (storage ??= getS3Config());
	await client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: bytes,
			ContentType: 'application/octet-stream',
			CacheControl: 'private, no-store'
		}),
		{ abortSignal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }
	);
	await readObject(kind, digest, signal);
	return digest;
}

export async function collectArtifacts() {
	await db
		.delete(rulesArtwork)
		.where(
			and(
				lt(rulesArtwork.createdAt, sql`now() - interval '2 hours'`),
				notExists(db.select({ id: jobs.id }).from(jobs).where(eq(jobs.artworkId, rulesArtwork.id)))
			)
		);
	// Published keys never expire. Protect live staging and pending archives
	// independently of their TTL (e.g. after a long consumer outage). Keep
	// each lock until S3 acknowledges deletion so PUT cannot overtake DELETE.
	await db.transaction(async (tx) => {
		const rows = await tx
			.select({ Key: rulesObjects.key })
			.from(rulesObjects)
			.where(
				and(
					lt(rulesObjects.expiresAt, sql`now()`),
					sql`${rulesObjects.key} not in (
				select 'rules/v1/archive/' || ${jobs.archiveDigest} from ${jobs} where ${active}
				union all
				select 'rules/v1/stage/' || (slot->>'digest') from ${rulesArtwork},
					json_array_elements(${rulesArtwork.slots}) as slot
				where slot->'reuse' is null
			)`
				)
			)
			.orderBy(rulesObjects.expiresAt)
			.limit(256)
			.for('update', { skipLocked: true });
		if (!rows.length) return;
		if (rows.some(({ Key }) => !/^rules\/v1\/(stage|art|archive)\/[a-f0-9]{64}$/.test(Key)))
			throw new Error('Invalid artifact key');
		const { bucket, client } = (storage ??= getS3Config());
		const result = await client.send(
			new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: rows } }),
			{
				abortSignal: AbortSignal.timeout(5000)
			}
		);
		if (result.Errors?.length) throw new Error('Incomplete rules cleanup');
		await tx.delete(rulesObjects).where(
			inArray(
				rulesObjects.key,
				rows.map(({ Key }) => Key)
			)
		);
	});
}

export async function reusable(
	projectId: string,
	digests: string[],
	tx: Transaction | typeof db = db
) {
	const images = new Map<string, Raster>();
	if (!digests.length) return images;
	if (digests.length > maxImages || digests.some((digest) => !digestPattern.test(digest)))
		error(400, 'Invalid artwork reference.');
	const rows = await tx
		.select(manifestFields)
		.from(rulesPublications)
		.where(
			and(
				eq(rulesPublications.projectId, projectId),
				isNull(rulesPublications.revokedAt),
				sql`(${rulesPublications.manifest}->'images')::jsonb ?| array[${sql.join(
					digests.map((d) => sql`${d}`),
					sql`, `
				)}]`
			)
		)
		.limit(maxImages)
		.for('share');
	for (const row of rows) {
		const manifest = verifyManifest(row);
		for (const digest of digests) {
			if (Object.hasOwn(manifest.images, digest)) images.set(digest, manifest.images[digest]);
		}
	}
	if (images.size !== digests.length) error(403, 'Artwork unavailable for this project.');
	return images;
}

export async function stage(userId: string, manifest: Manifest, parts: Map<string, Uint8Array>) {
	const { projectId, checkpointId, expectedDigest, entries } = manifest;
	await assertPublisher(userId, projectId);
	if (
		entries.length > 4096 ||
		parts.size > maxImages ||
		Buffer.byteLength(JSON.stringify(manifest)) > 256 * 1024
	)
		error(413, 'Too many images.');
	const keys = new Set<string>();
	const references = new Set<string>();
	const used = new Set<string>();
	for (const entry of entries) {
		const key = slotKey(entry);
		if (
			keys.has(key) ||
			(entry.side === 'background' ? entry.cardId !== undefined : !entry.cardId) ||
			(entry.part !== undefined) === (entry.digest !== undefined)
		)
			error(400, 'Invalid artwork slot.');
		keys.add(key);
		if (entry.digest !== undefined) references.add(entry.digest);
		if (entry.part !== undefined) {
			if (!parts.has(entry.part)) error(400, 'Missing artwork part.');
			used.add(entry.part);
		}
	}
	if (used.size !== parts.size) error(400, 'Unexpected artwork part.');
	const reused = await reusable(projectId, [...references]);
	const uploads = new Map<string, { digest: string; size: number }>();
	let size = 0;
	for (const [part, bytes] of parts) {
		size += bytes.byteLength;
		if (!bytes.byteLength || bytes.byteLength > limit.stage || size > 8 * mib)
			error(413, 'Invalid artwork size.');
		uploads.set(part, { digest: sha256(bytes), size: bytes.byteLength });
	}
	const slots: StagedSlot[] = entries.map(({ cardId, side, part, digest }) => {
		if (part !== undefined) return { cardId, side, ...uploads.get(part)! };
		const reuse = reused.get(digest!)!;
		return { cardId, side, digest: digest!, size: reuse.size, reuse };
	});
	// Reserve an opaque ID and charge failed writes too. The ID is only
	// disclosed after every part has been read back and verified.
	const id = await db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(711402, 1)`);
		await assertPublisher(userId, projectId, tx);
		const [usage] = await tx
			.select({
				total: count(),
				owner: sql<number>`count(*) filter (where ${rulesArtwork.ownerId} = ${userId})`.mapWith(
					Number
				)
			})
			.from(rulesArtwork)
			.where(gt(rulesArtwork.createdAt, sql`now() - interval '1 hour'`));
		if (usage.owner >= 20 || usage.total >= 128) error(429, 'Artwork quota exceeded.');
		const [row] = await tx
			.insert(rulesArtwork)
			.values({ ownerId: userId, projectId, checkpointId, expectedDigest, slots })
			.returning({ id: rulesArtwork.id });
		return row.id;
	});
	const signal = AbortSignal.timeout(60_000);
	for (const bytes of parts.values()) await writeObject('stage', bytes, signal);
	return id;
}

// Match each independently derived slot exactly once. A shared upload is
// decoded once and must agree on dimensions everywhere it is used.
export function bindArtwork(input: Input, slots: StagedSlot[]) {
	const available = new Map(slots.map((slot) => [slotKey(slot), slot]));
	if (available.size !== slots.length || slots.length !== input.entries.length)
		error(400, 'Artwork does not match checkpoint.');
	const images = new Map<string, Raster>();
	let pixels = 0;
	let size = 0;
	return input.entries.map((entry) => {
		const key = slotKey(entry);
		const slot = available.get(key);
		available.delete(key);
		if (!slot) error(400, 'Missing or duplicate artwork slot.');
		const { width, height } = entry;
		if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 2048))
			error(400, 'Invalid image dimensions.');
		const image = `${slot.reuse ? 'art' : 'stage'}/${slot.digest}`;
		const previous = images.get(image);
		const expected = previous ?? slot.reuse;
		if (
			expected &&
			(expected.width !== width || expected.height !== height || expected.size !== slot.size)
		)
			error(400, 'Artwork dimensions do not match.');
		if (!previous) {
			images.set(image, { width, height, size: slot.size });
			pixels += width * height;
			size += slot.size;
			if (images.size > maxImages || pixels > 32_000_000 || size > 8 * mib)
				error(413, 'Artwork exceeds publication limits.');
		}
		return { ...entry, ...slot, image };
	});
}

function fingerprint(userId: string, body: Request) {
	const secret = process.env.RULES_INTERNAL_TOKEN;
	if (!secret) error(503, 'Rules publishing unavailable.');
	return createHmac('sha256', secret)
		.update(
			JSON.stringify([
				'rules:v1',
				userId,
				body.projectId,
				body.checkpointId,
				body.expectedDigest,
				body.artworkId,
				body.password ?? null
			])
		)
		.digest('hex');
}

export async function existing(
	userId: string,
	key: string,
	body: Request,
	tx: Transaction | typeof db = db
) {
	const [row] = await tx
		.select({ id: jobs.id, fingerprint: jobs.fingerprint })
		.from(jobs)
		.where(and(eq(jobs.ownerId, userId), eq(jobs.key, key)));
	if (row && row.fingerprint !== fingerprint(userId, body))
		error(409, 'Idempotency key already used.');
	return row?.id;
}

async function assertCapacity(userId: string, key: string, tx: Transaction | typeof db) {
	const [usage] = await tx
		.select({
			total: count(),
			owner: sql<number>`count(*) filter (where ${jobs.ownerId} = ${userId})`.mapWith(Number),
			pending: sql<number>`count(*) filter (where ${active})`.mapWith(Number),
			ownPending:
				sql<number>`count(*) filter (where ${active} and ${jobs.ownerId} = ${userId})`.mapWith(
					Number
				)
		})
		.from(jobs)
		.where(
			and(
				gt(jobs.createdAt, sql`now() - interval '1 hour'`),
				not(and(eq(jobs.ownerId, userId), eq(jobs.key, key))!)
			)
		);
	if (usage.owner >= 12 || usage.total >= 100 || usage.pending >= 16 || usage.ownPending >= 2)
		error(429, 'Publication queue full.');
}

export async function enqueue(
	userId: string,
	key: string,
	body: Request,
	archive: Archive,
	input: Input
) {
	const { projectId, checkpointId, expectedDigest, artworkId } = body;
	await assertPublisher(userId, projectId);
	const prior = await existing(userId, key, body);
	if (prior) return prior;
	if (
		!archive.pin ||
		typeof archive.pin !== 'object' ||
		!('projectId' in archive.pin) ||
		archive.pin.projectId !== projectId ||
		!('checkpointId' in archive.pin) ||
		archive.pin.checkpointId !== checkpointId ||
		sha256(JSON.stringify(archive.pin)) !== expectedDigest
	)
		error(422, 'invalid_source');
	await assertCapacity(userId, key, db);
	const valid = and(
		eq(rulesArtwork.id, artworkId),
		eq(rulesArtwork.ownerId, userId),
		eq(rulesArtwork.projectId, projectId),
		eq(rulesArtwork.checkpointId, checkpointId),
		eq(rulesArtwork.expectedDigest, expectedDigest),
		gt(rulesArtwork.createdAt, sql`now() - interval '2 hours'`)
	);
	const [art] = await db.select().from(rulesArtwork).where(valid);
	if (!art) error(400, 'Artwork missing or expired.');
	bindArtwork(input, art.slots);
	const archiveDigest = await writeObject(
		'archive',
		Buffer.from(JSON.stringify({ ...archive, input })),
		AbortSignal.timeout(30_000)
	);
	const passwordHash = body.password?.trim() ? hashPassword(body.password.trim()) : null;
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(711402, 2)`);
		await assertPublisher(userId, projectId, tx);
		const found = await existing(userId, key, body, tx);
		if (found) return found;
		const [upload] = await tx
			.select({ id: rulesArtwork.id })
			.from(rulesArtwork)
			.where(valid)
			.for('share');
		if (!upload) error(400, 'Artwork expired.');
		await assertCapacity(userId, key, tx);
		const [row] = await tx
			.insert(jobs)
			.values({
				ownerId: userId,
				key,
				fingerprint: fingerprint(userId, body),
				passwordHash,
				projectId,
				checkpointId,
				expectedDigest,
				artworkId,
				archiveDigest
			})
			.returning({ id: jobs.id });
		return row.id;
	});
}

export async function status(userId: string, submissionId: string) {
	const [row] = await db
		.select({
			state: jobs.state,
			projectId: jobs.projectId,
			stage: jobs.stage,
			code: jobs.code,
			playtestId: privateRooms.inviteCode,
			privateRoomId: privateRooms.id
		})
		.from(jobs)
		.leftJoin(privateRooms, eq(privateRooms.publicationId, jobs.id))
		.where(and(eq(jobs.ownerId, userId), eq(jobs.id, submissionId)));
	if (!row) return undefined;
	const { state, stage, code, playtestId, privateRoomId } = row;
	if (state === 'ready') {
		await assertPublisher(userId, row.projectId);
		const [publication] = await db
			.select({ ...manifestFields, setup: rulesPublications.setup })
			.from(rulesPublications)
			.where(and(eq(rulesPublications.id, submissionId), isNull(rulesPublications.revokedAt)));
		if (!publication || !playtestId || !privateRoomId)
			return { state: 'failed', stage: 'publication', code: 'unavailable' };
		const manifest = verifyManifest(publication);
		if (sha256(JSON.stringify(publication.setup)) !== manifest.setupDigest)
			error(503, 'unavailable');
		const entries: (ArtworkSlot & { digest: string })[] = [];
		if (manifest.background) entries.push({ side: 'background', digest: manifest.background });
		for (const [cardId, card] of Object.entries(publication.setup.art)) {
			entries.push(
				{ cardId, side: 'front', digest: card.front },
				{ cardId, side: 'back', digest: card.back }
			);
		}
		return { state, playtestId, privateRoomId, invitePath: `/playtests/${playtestId}`, entries };
	}
	if (state === 'failed') return { state, stage, code };
	return { state };
}

export async function rulesMetadata(playtestId: string): Promise<PlaytestMetadata | null> {
	const [row] = await db
		.select({
			projectName: rulesPublications.projectName,
			createdAt: privateRooms.createdAt,
			ownerId: privateRooms.ownerUserId,
			privateRoomId: privateRooms.id
		})
		.from(privateRooms)
		.innerJoin(rulesPublications, eq(privateRooms.publicationId, rulesPublications.id))
		.where(and(eq(privateRooms.inviteCode, playtestId), isNull(rulesPublications.revokedAt)));
	if (!row) return null;
	return {
		version: 1,
		id: playtestId,
		projectName: row.projectName,
		privateRoomId: row.privateRoomId,
		createdByUserId: row.ownerId,
		createdAt: row.createdAt.toISOString(),
		files: []
	};
}
