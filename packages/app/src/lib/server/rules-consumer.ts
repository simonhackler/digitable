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
	type Raster,
	type RulesManifest,
	type StagedSlot
} from '@svg-table/db/schema';
import { tableLayout, type RulesSetup } from '@svg-table/table/rules';
import { logWarn } from './otel-log';
import { preflight } from './rules-build';
import {
	assertPublisher,
	bindArtwork,
	collectArtifacts,
	objectKey,
	readObject,
	reusable,
	writeObject,
	type ArchivedInput,
	type Input
} from './rules-store';

const attempts = 3;
const running = inArray(jobs.state, ['building', 'checking']);
const pending = inArray(jobs.state, ['queued', 'building', 'checking']);
const now = sql`clock_timestamp()`;
const expired = lte(jobs.createdAt, sql`clock_timestamp() - interval '30 minutes'`);
const released = { lease: null, artworkId: null, passwordHash: null };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Claim = typeof jobs.$inferSelect & { lease: string };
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

async function normalize(input: Input, slots: StagedSlot[], signal: AbortSignal) {
	const bound = bindArtwork(input, slots);
	const normalized = new Map<string, string>();
	const images: Record<string, Raster> = {};
	const art: RulesSetup['art'] = Object.create(null);
	let total = 0;
	let background: string | null = null;
	let dataUrl: string | null = null;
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
				if (total > 8 * 1024 ** 2) throw new JobError('limit');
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
			const bytes = await readObject('art', digest, signal);
			dataUrl = `data:image/webp;base64,${bytes.toString('base64')}`;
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
	return { art, images, background, layout: tableLayout(input.layout.table, dataUrl) };
}

async function preparePublication(
	row: Claim,
	{ input, pin, projectName }: Omit<ArchivedInput, 'files'>,
	{ art, images, background, layout }: Awaited<ReturnType<typeof normalize>>,
	bundle: Uint8Array,
	signal: AbortSignal
) {
	const { setup, bundleDigest, runnerDigest } = await preflight(input, art, bundle, signal);
	const { id, projectId, checkpointId, expectedDigest, archiveDigest } = row;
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
	const keys = [
		objectKey('archive', archiveDigest),
		...Object.keys(images).map((digest) => objectKey('art', digest))
	];
	return { publication, keys, bundle };
}

async function persistPublication(
	tx: Transaction,
	{ publication, keys, bundle }: Awaited<ReturnType<typeof preparePublication>>
) {
	const retained = await tx
		.update(rulesObjects)
		.set({ expiresAt: null })
		.where(inArray(rulesObjects.key, keys))
		.returning({ key: rulesObjects.key });
	if (retained.length !== keys.length) throw new Error('Artifact reservation lost');
	const { bundleDigest } = publication;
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

async function publish(row: Claim) {
	const signal = AbortSignal.timeout(270_000);
	let stage = 'archive';
	async function progress(state: 'building' | 'checking') {
		stage = state === 'building' ? 'build' : 'preflight';
		const [current] = await db
			.update(jobs)
			.set({ state })
			.where(owns(row))
			.returning({ id: jobs.id });
		if (!current) throw new Error('Lease expired');
	}
	try {
		const { id, ownerId, projectId, checkpointId, expectedDigest, archiveDigest, passwordHash } =
			row;
		await assertPublisher(ownerId, projectId);
		const [art] = await db
			.select()
			.from(rulesArtwork)
			.where(
				and(
					eq(rulesArtwork.id, row.artworkId!),
					eq(rulesArtwork.ownerId, ownerId),
					eq(rulesArtwork.projectId, projectId),
					eq(rulesArtwork.checkpointId, checkpointId),
					eq(rulesArtwork.expectedDigest, expectedDigest)
				)
			);
		if (!art) throw new JobError('invalid');
		const bytes = await readObject('archive', archiveDigest, signal);
		const { input, pin, projectName } = JSON.parse(bytes.toString('utf8')) as ArchivedInput;
		const reused = [...new Set(art.slots.filter((slot) => slot.reuse).map((slot) => slot.digest))];
		stage = 'image';
		await reusable(projectId, reused);
		const artwork = await normalize(input, art.slots, signal);
		await progress('building');
		const bundle = await buildJob(input.source, input.bindings, signal);
		await progress('checking');
		const prepared = await preparePublication(
			row,
			{ input, pin, projectName },
			artwork,
			bundle,
			signal
		);
		stage = 'publication';
		await db.transaction(async (tx) => {
			await assertPublisher(ownerId, projectId, tx);
			await reusable(projectId, reused, tx);
			signal.throwIfAborted();
			await persistPublication(tx, prepared);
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
			const [ready] = await tx
				.update(jobs)
				.set({ state: 'ready', ...released })
				.where(owns(row))
				.returning({ id: jobs.id });
			if (!ready) throw new Error('Lease expired');
		});
	} catch (cause) {
		const code = signal.aborted
			? 'timeout'
			: cause instanceof JobError
				? cause.code
				: isHttpError(cause, 403)
					? 'forbidden'
					: stage === 'build' || stage === 'preflight'
						? 'invalid'
						: 'unavailable';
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
