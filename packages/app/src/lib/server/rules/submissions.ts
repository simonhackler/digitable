import { createHmac } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { publicationLimits, PublicationTooLarge } from '@digitable/project';
import z from 'zod';
import { and, count, eq, gt, isNull, not, sql } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { hashPassword } from '@svg-table/db/private-rooms';
import { manifestFields, sha256, verifyManifest } from '@svg-table/db/rules';
import {
	privateRooms,
	rulesArtwork,
	rulesPublications,
	rulesSubmissions as jobs
} from '@svg-table/db/schema';
import type { ArtworkSlot } from '$lib/playtests/publication-contract';
import type { PlaytestMetadata } from '../playtest-storage';
import { active, assertPublisher, countIf, type Transaction } from './access';
import { writeObject } from './artifacts';
import { artworkFor, bindArtwork } from './artwork';
import { materialize, type PublicationInput } from './input';
import { checkpoint, decode, readWire, fail } from './request';

const exportLimit = publicationLimits.wire;
export const submission = z.strictObject({
	...checkpoint,
	artworkId: z.uuid(),
	password: z.string().optional()
});
type Submission = z.infer<typeof submission>;
const archiveSchema = z.strictObject({
	pin: z.record(z.string(), z.unknown()),
	projectName: z.string().min(1),
	files: z.array(z.strictObject({ path: z.string(), contentBase64: z.string() })).max(513)
});

export type PublicationArchive = z.infer<typeof archiveSchema> & { input: PublicationInput };

async function exportCheckpoint(userId: string, body: Submission) {
	if (!env.RULES_SYNC_URL || !env.RULES_INTERNAL_TOKEN) fail(503, 'unavailable');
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
	});
	try {
		if (response.status === 409) return undefined;
		if (response.status === 403) fail(403, 'forbidden');
		if (response.status === 413) fail(413, 'limit');
		if (response.status === 429) fail(429, 'busy');
		if (response.status === 422) fail(422, 'invalid_source');
		if (response.status !== 200 || response.headers.has('content-encoding'))
			fail(503, 'unavailable');
		return await readWire(response, exportLimit, async (until) =>
			decode(await until(null, exportLimit), archiveSchema, 502)
		);
	} finally {
		await response.body?.cancel().catch(() => {});
	}
}

export async function submitPublication(userId: string, key: string, body: Submission) {
	const { password, ...pin } = body;
	const { projectId, checkpointId, expectedDigest, artworkId } = pin;
	if (!env.RULES_INTERNAL_TOKEN) fail(503, 'unavailable');
	const identity = [
		'rules:v1',
		userId,
		projectId,
		checkpointId,
		expectedDigest,
		artworkId,
		password ?? null
	];
	const fingerprint = createHmac('sha256', env.RULES_INTERNAL_TOKEN)
		.update(JSON.stringify(identity))
		.digest('hex');
	const owner = eq(jobs.ownerId, userId);
	const sameKey = and(owner, eq(jobs.key, key))!;
	// Replays bypass capacity. Repeat under the queue lock for concurrent submissions.
	async function admit(tx: Transaction | typeof db) {
		await assertPublisher(userId, projectId, tx);
		const [row] = await tx
			.select({ id: jobs.id, fingerprint: jobs.fingerprint })
			.from(jobs)
			.where(sameKey);
		if (row && row.fingerprint !== fingerprint) fail(409, 'conflict');
		if (row) return row.id;
		const [usage] = await tx
			.select({
				total: count(),
				owner: countIf(owner),
				pending: countIf(active),
				ownPending: countIf(and(active, owner)!)
			})
			.from(jobs)
			.where(and(gt(jobs.createdAt, sql`now() - interval '1 hour'`), not(sameKey)));
		if (usage.owner >= 12 || usage.total >= 100 || usage.pending >= 16 || usage.ownPending >= 2)
			fail(429, 'busy');
	}

	const prior = await admit(db);
	if (prior) return prior;
	const valid = and(
		artworkFor(userId, pin),
		gt(rulesArtwork.createdAt, sql`now() - interval '2 hours'`)
	);
	const [art] = await db.select().from(rulesArtwork).where(valid);
	if (!art) fail(400, 'artwork_expired');
	const archive = await exportCheckpoint(userId, body);
	if (!archive) return;
	if (
		archive.pin.projectId !== projectId ||
		archive.pin.checkpointId !== checkpointId ||
		sha256(JSON.stringify(archive.pin)) !== expectedDigest
	)
		fail(422, 'invalid_source');
	const input = await materialize(archive.projectName, archive.files).catch((cause: unknown) => {
		if (cause instanceof PublicationTooLarge) fail(413, 'limit');
		fail(422, 'invalid_source');
	});
	bindArtwork(input, art.slots);
	const archiveDigest = await writeObject(
		'archive',
		Buffer.from(JSON.stringify({ ...archive, input })),
		AbortSignal.timeout(30_000)
	);
	const passwordHash = password?.trim() ? hashPassword(password.trim()) : null;
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(711402, 2)`);
		const found = await admit(tx);
		if (found) return found;
		const [upload] = await tx
			.select({ id: rulesArtwork.id })
			.from(rulesArtwork)
			.where(valid)
			.for('share');
		if (!upload) fail(400, 'artwork_expired');
		const [row] = await tx
			.insert(jobs)
			.values({ ownerId: userId, key, fingerprint, passwordHash, ...pin, archiveDigest })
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
			fail(503, 'unavailable');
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
