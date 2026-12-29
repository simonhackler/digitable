import { randomUUID } from 'node:crypto';
import { isHttpError } from '@sveltejs/kit';
import { job, JobError } from '@digitable/rules-protocol/client';
import { and, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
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
import { buildPublication } from './rules-build';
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
	const sizes = new Map<string, number>();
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
			if (!sizes.has(digest)) {
				total += raster.byteLength;
				if (total > 8 * 1024 ** 2) throw new JobError('limit');
				if (!slot.reuse) await writeObject('art', raster, signal);
				sizes.set(digest, raster.byteLength);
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
	return { art, sizes, images, background, layout: tableLayout(input.layout.table, dataUrl) };
}

type Source = {
	id: string;
	projectId: string | null;
	checkpointId: string;
	pinDigest: string;
	archiveDigest: string;
	projectName: string;
	pin: unknown;
};

async function prepare(
	source: Source,
	input: Input,
	slots: StagedSlot[],
	signal: AbortSignal,
	progress: (stage: 'building' | 'checking') => Promise<void>
) {
	const { art, images, sizes, background, layout } = await normalize(input, slots, signal);
	await progress('building');
	const { game, bundle, bundleDigest } = await buildPublication(input, art, signal, sizes, () =>
		progress('checking')
	);
	if (sha256(bundle) !== bundleDigest) throw new JobError('invalid');
	const setup: RulesSetup = { gameId: game, table: input.table, art };
	const { id, projectId, checkpointId, pinDigest, archiveDigest, pin, projectName } = source;
	const manifest: RulesManifest = {
		version: 1,
		protocol: 1,
		checkpoint: 1,
		id,
		projectId,
		checkpointId,
		pinDigest,
		archiveDigest,
		game,
		minPlayers: input.minPlayers,
		maxPlayers: input.maxPlayers,
		images,
		background,
		setupDigest: sha256(JSON.stringify(setup)),
		layoutDigest: sha256(JSON.stringify(layout)),
		bundleDigest,
		// The pinned builder closure includes the toolchain, engine, runtime and table packages.
		builderDigest: process.env.RULES_BUILDER_DIGEST ?? '',
		runnerDigest: process.env.RULES_RUNNER_DIGEST ?? ''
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
	return async (tx: Transaction) => {
		signal.throwIfAborted();
		const retained = await tx
			.update(rulesObjects)
			.set({ expiresAt: null })
			.where(inArray(rulesObjects.key, keys))
			.returning({ key: rulesObjects.key });
		if (retained.length !== keys.length) throw new Error('Artifact reservation lost');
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
	};
}

async function publish(row: Claim) {
	const signal = AbortSignal.timeout(270_000);
	let stage = 'archive';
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
		const { pin, projectName, input } = JSON.parse(bytes.toString('utf8')) as ArchivedInput;
		const reused = [...new Set(art.slots.filter((slot) => slot.reuse).map((slot) => slot.digest))];
		stage = 'image';
		await reusable(projectId, reused);
		const persist = await prepare(
			{
				id,
				projectId,
				projectName,
				checkpointId,
				pin,
				pinDigest: expectedDigest,
				archiveDigest
			},
			input,
			art.slots,
			signal,
			async (state) => {
				stage = state === 'building' ? 'build' : 'preflight';
				const [current] = await db
					.update(jobs)
					.set({ state })
					.where(owns(row))
					.returning({ id: jobs.id });
				if (!current) throw new Error('Lease expired');
			}
		);
		stage = 'publication';
		await db.transaction(async (tx) => {
			await assertPublisher(ownerId, projectId, tx);
			await reusable(projectId, reused, tx);
			await persist(tx);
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

// Offline migration only. The caller supplies dimensions and the pinned
// Western sources; legacy pixels take the same isolated path as new ones.
export async function backfillPublication(
	privateRoomId: string,
	projectName: string,
	input: Input,
	artwork: Uint8Array[],
	commit: boolean
) {
	const [room] = await db.select().from(privateRooms).where(eq(privateRooms.id, privateRoomId));
	if (
		!room?.rules ||
		room.publicationId ||
		!room.inviteCode ||
		artwork.length !== input.entries.length ||
		process.env.RULES_ENABLED !== '1'
	)
		throw new Error('Not a legacy invitation');
	const signal = AbortSignal.timeout(270_000);
	const id = randomUUID();
	const pin = { privateRoomId, legacy: sha256(JSON.stringify(room.rules)) };
	const slots = input.entries.map(({ cardId, side }, i) => ({
		cardId,
		side,
		digest: sha256(artwork[i]),
		size: artwork[i].byteLength
	}));
	bindArtwork(input, slots);
	for (const bytes of new Map(artwork.map((bytes, i) => [slots[i].digest, bytes])).values())
		await writeObject('stage', bytes, signal);
	const archive = Buffer.from(JSON.stringify({ pin, projectName, input, legacy: room.rules }));
	const archiveDigest = await writeObject('archive', archive, signal);
	const persist = await prepare(
		{
			id,
			projectId: null,
			projectName,
			pin,
			checkpointId: privateRoomId,
			pinDigest: sha256(JSON.stringify(pin)),
			archiveDigest
		},
		input,
		slots,
		signal,
		async () => {}
	);
	if (!commit) return;
	await db.transaction(async (tx) => {
		await persist(tx);
		const [updated] = await tx
			.update(privateRooms)
			.set({ publicationId: id, rules: null })
			.where(
				and(
					eq(privateRooms.id, privateRoomId),
					eq(privateRooms.inviteCode, room.inviteCode!),
					isNull(privateRooms.publicationId),
					isNotNull(privateRooms.rules),
					eq(privateRooms.rules, room.rules!)
				)
			)
			.returning({ id: privateRooms.id });
		if (!updated) throw new Error('Legacy invitation changed');
	});
	return id;
}
