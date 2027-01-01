import { randomUUID } from 'node:crypto';
import { isHttpError } from '@sveltejs/kit';
import { buildJob, job, JobError } from '@digitable/rules-protocol/client';
import { and, eq, gt, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { manifestDigest, sha256, verifyManifest } from '@svg-table/db/rules';
import {
	privateRoomMembers,
	privateRooms,
	rulesArtwork,
	rulesBundles,
	rulesObjects,
	rulesPublications,
	rulesSubmissions as jobs,
	type RulesManifest
} from '@svg-table/db/schema';
import type { RulesSetup } from '@svg-table/table/rules';
import { logWarn } from '../otel-log';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { assertPublisher, active as pending, type Transaction } from './access';
import { collectArtifacts, objectKey, readObject } from './artifacts';
import { artworkFor, normalize, reusable } from './artwork';
import type { PublicationArchive } from './submissions';
import type { PublicationErrorCode } from '$lib/playtests/publication-contract';

const attempts = 3;
const running = inArray(jobs.state, ['building', 'checking']);

const now = sql`clock_timestamp()`;
const expired = lte(jobs.createdAt, sql`clock_timestamp() - interval '30 minutes'`);
const released = { lease: null, artworkId: null, passwordHash: null };

type Claim = typeof jobs.$inferSelect & { lease: string };
type NormalizedArtwork = Pick<RulesSetup, 'art'> & Pick<RulesManifest, 'images' | 'background'>;
const owns = (row: Claim) =>
	and(
		eq(jobs.id, row.id),
		eq(jobs.lease, row.lease),
		running,
		gt(jobs.availableAt, now),
		gt(jobs.createdAt, sql`clock_timestamp() - interval '30 minutes'`)
	);

async function claim() {
	return db.transaction(async (tx) => {
		// One publishing slot across replicas, including during rolling deploys.
		await tx.execute(sql`select pg_advisory_xact_lock(711402, 3)`);
		await tx
			.update(jobs)
			.set({ state: 'failed', stage: 'publication', code: 'timeout', ...released })
			.where(
				and(pending, or(expired, and(gte(jobs.attempts, attempts), lte(jobs.availableAt, now))))
			);
		const [busy] = await tx
			.select({ id: jobs.id })
			.from(jobs)
			.where(and(running, gt(jobs.availableAt, now)))
			.limit(1);
		if (busy) return;
		const [next] = await tx
			.select({ id: jobs.id })
			.from(jobs)
			.where(and(pending, lte(jobs.availableAt, now)))
			.orderBy(jobs.availableAt, jobs.createdAt)
			.limit(1)
			.for('update', { skipLocked: true });
		if (!next) return;
		const lease = randomUUID();
		const [row] = await tx
			.update(jobs)
			.set({
				state: 'building',
				attempts: sql`${jobs.attempts} + 1`,
				lease,
				availableAt: sql`clock_timestamp() + interval '5 minutes'`
			})
			.where(eq(jobs.id, next.id))
			.returning();
		return { ...row, lease };
	});
}

async function preparePublication(
	row: Claim,
	{ input, pin, projectName }: PublicationArchive,
	{ art, images, background }: NormalizedArtwork,
	bundle: Uint8Array,
	signal: AbortSignal
) {
	const runnerDigest = process.env.RULES_RUNNER_DIGEST;
	if (process.env.RULES_ENABLED !== '1' || !runnerDigest) throw new Error('Rules unavailable');
	const bundleDigest = sha256(bundle);
	const setup: RulesSetup = { gameId: '', table: input.table, art };
	for (let numPlayers = input.minPlayers; numPlayers <= input.maxPlayers; numPlayers++) {
		const seed = randomUUID();
		const result = await job('preflight', { table: input.table, numPlayers, seed }, bundle, {
			signal,
			runnerDigest,
			bundleDigest
		});
		const execution = validateExecution(parseJson(result), {
			op: 'initialize',
			game: setup.gameId,
			numPlayers,
			setup,
			seed
		});
		setup.gameId = execution.checkpoint.game;
	}
	const { id, projectId, checkpointId, expectedDigest, archiveDigest } = row;
	const layout = input.layout;
	const manifest: RulesManifest = {
		version: 1,
		protocol: 1,
		checkpoint: 1,
		id,
		projectId,
		checkpointId,
		pinDigest: expectedDigest,
		archiveDigest,
		game: setup.gameId,
		minPlayers: input.minPlayers,
		maxPlayers: input.maxPlayers,
		images,
		background,
		setupDigest: sha256(JSON.stringify(setup)),
		layoutDigest: sha256(JSON.stringify(layout)),
		bundleDigest,
		// The pinned builder closure includes the toolchain, engine, runtime and table packages.
		builderDigest: process.env.RULES_BUILDER_DIGEST ?? '',
		runnerDigest
	};
	const publication = {
		id,
		projectId,
		projectName,
		pin,
		manifest,
		manifestDigest: manifestDigest(manifest),
		bundleDigest,
		setup,
		layout
	};
	verifyManifest(publication);
	return publication;
}

async function persistPublication(
	tx: Transaction,
	publication: typeof rulesPublications.$inferInsert,
	bundle: Uint8Array
) {
	const { images, archiveDigest, bundleDigest } = publication.manifest;
	const keys = [
		objectKey('archive', archiveDigest),
		...Object.keys(images).map((digest) => objectKey('art', digest))
	];
	const retained = await tx
		.update(rulesObjects)
		.set({ expiresAt: null })
		.where(inArray(rulesObjects.key, keys));
	if (retained.rowCount !== keys.length) throw new Error('Artifact reservation lost');
	await tx
		.insert(rulesBundles)
		.values({ digest: bundleDigest, bytes: Buffer.from(bundle) })
		.onConflictDoNothing();
	const [stored] = await tx
		.select()
		.from(rulesBundles)
		.where(eq(rulesBundles.digest, bundleDigest))
		.for('share');
	if (sha256(stored.bytes) !== bundleDigest) throw new Error('Corrupt stored bundle');
	await tx.insert(rulesPublications).values(publication);
}

function failureCode(cause: unknown, stage: string): PublicationErrorCode {
	if (cause instanceof JobError) return cause.code;
	if (isHttpError(cause, 403)) {
		if ('code' in cause.body && cause.body.code === 'reuse_expired') return 'reuse_expired';
		return 'forbidden';
	}
	return stage === 'build' || stage === 'preflight' ? 'invalid' : 'unavailable';
}

async function publish(row: Claim) {
	const signal = AbortSignal.timeout(270_000);
	let stage = 'archive';
	async function progress(
		state: 'building' | 'checking' | 'ready',
		tx: Transaction | typeof db = db
	) {
		const values = state === 'ready' ? { state, ...released } : { state };
		const result = await tx.update(jobs).set(values).where(owns(row));
		if (!result.rowCount) throw new Error('Lease expired');
	}
	try {
		const { id, ownerId, projectId, archiveDigest, passwordHash } = row;
		await assertPublisher(ownerId, projectId);
		const [art] = await db.select().from(rulesArtwork).where(artworkFor(ownerId, row));
		if (!art) throw new JobError('invalid');
		const bytes = await readObject('archive', archiveDigest, signal);
		const archive = JSON.parse(bytes.toString('utf8')) as PublicationArchive;
		const { input } = archive;
		const reused = [...new Set(art.slots.filter((slot) => slot.reuse).map((slot) => slot.digest))];
		stage = 'image';
		await reusable(projectId, reused);
		const artwork = await normalize(input, art.slots, signal);
		stage = 'build';
		await progress('building');
		const bundle = await buildJob(input.source, input.bindings, signal);
		stage = 'preflight';
		await progress('checking');
		const prepared = await preparePublication(row, archive, artwork, bundle, signal);
		stage = 'publication';
		await db.transaction(async (tx) => {
			await assertPublisher(ownerId, projectId, tx);
			await reusable(projectId, reused, tx);
			signal.throwIfAborted();
			await persistPublication(tx, prepared, bundle);
			const [room] = await tx
				.insert(privateRooms)
				.values({
					ownerUserId: ownerId,
					inviteCode: randomUUID(),
					publicationId: id,
					passwordHash
				})
				.returning({ id: privateRooms.id });
			await tx
				.insert(privateRoomMembers)
				.values({ privateRoomId: room.id, userId: ownerId, role: 'owner' });
			// This is the commit fence. Use the database wall clock after every
			// blocking write; rollback also removes the invitation and membership.
			signal.throwIfAborted();
			await progress('ready', tx);
		});
	} catch (cause) {
		const code = signal.aborted ? 'timeout' : failureCode(cause, stage);
		const retry = row.attempts < attempts && (code === 'busy' || code === 'unavailable');
		await db
			.update(jobs)
			.set(
				retry
					? {
							state: 'queued',
							lease: null,
							availableAt: sql`clock_timestamp() + interval '10 seconds'`
						}
					: { state: 'failed', stage, code, ...released }
			)
			.where(owns(row));
		logWarn('rules publication attempt failed', { stage, code, retry });
	}
}

export async function consume() {
	if (process.env.RULES_ENABLED !== '1') return;
	const row = await claim();
	if (row) await publish(row);
}

let started = false;
export function startConsumer() {
	if (started) return;
	started = true;
	// After adapter-node closes the listener, drain the current job. Polling
	// again would keep the database pool alive and claim work during shutdown.
	process.once('sveltekit:shutdown', () => {
		started = false;
	});
	const run = async (task: () => Promise<void>, delay: number) => {
		if (!started) return;
		await task().catch(() => logWarn('rules background task unavailable'));
		if (started) setTimeout(() => void run(task, delay), delay).unref();
	};
	void run(consume, 1500);
	void run(collectArtifacts, 10_000);
}
