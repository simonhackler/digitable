import { createHash, randomUUID } from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { Execution } from '@digitable/rules-runtime';
import type { RulesSetup } from '@svg-table/table/rules';
import { db } from './client';
import {
	matchExpiry,
	privateRooms,
	rulesBundles,
	rulesMatches,
	rulesPublications,
	type RulesManifest
} from './schema';

export type Publication = {
	id: string;
	game: string;
	minPlayers: number;
	maxPlayers: number;
	setup: RulesSetup;
	bundle: Uint8Array;
	bundleDigest: string;
	runnerDigest: string;
};

export function sha256(data: string | Uint8Array) {
	return createHash('sha256').update(data).digest('hex');
}

// Only the manifest is canonicalized. Its hashes bind the exact serialized
// setup/layout bytes, including any observable iteration order.
export function manifestDigest(manifest: RulesManifest) {
	return sha256(
		JSON.stringify(manifest, (_, value: unknown) =>
			value && typeof value === 'object' && !Array.isArray(value)
				? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
				: value
		)
	);
}

export const manifestFields = {
	id: rulesPublications.id,
	projectId: rulesPublications.projectId,
	manifest: rulesPublications.manifest,
	manifestDigest: rulesPublications.manifestDigest,
	bundleDigest: rulesPublications.bundleDigest
};

export function verifyManifest(
	row: Pick<typeof rulesPublications.$inferSelect, keyof typeof manifestFields>
) {
	const m = row.manifest;
	if (
		process.env.RULES_ENABLED !== '1' ||
		m.version !== 1 ||
		m.protocol !== 1 ||
		m.checkpoint !== 1 ||
		m.id !== row.id ||
		m.projectId !== row.projectId ||
		m.bundleDigest !== row.bundleDigest ||
		manifestDigest(m) !== row.manifestDigest ||
		!Number.isInteger(m.minPlayers) ||
		!Number.isInteger(m.maxPlayers) ||
		m.minPlayers < 1 ||
		m.maxPlayers > 20 ||
		m.minPlayers > m.maxPlayers ||
		!m.game ||
		![
			m.runnerDigest,
			m.builderDigest,
			m.bundleDigest,
			m.pinDigest,
			m.archiveDigest,
			m.setupDigest,
			m.layoutDigest,
			...Object.keys(m.images)
		].every((digest) => /^[0-9a-f]{64}$/.test(digest)) ||
		(m.background !== null && !Object.hasOwn(m.images, m.background)) ||
		m.runnerDigest !== process.env.RULES_RUNNER_DIGEST ||
		m.builderDigest !== process.env.RULES_BUILDER_DIGEST
	)
		throw new Error('Unapproved rules publication');
	return m;
}

export async function loadPublication(id: string): Promise<Publication> {
	const [row] = await db
		.select({
			...manifestFields,
			// Keep the private authoring pin out of the game server. json stores
			// the exact UTF-8 serialization whose digest the sync service checked.
			pinDigest: sql<string>`encode(sha256(convert_to(${rulesPublications.pin}::text, 'UTF8')), 'hex')`,
			layoutDigest: sql<string>`encode(sha256(convert_to(${rulesPublications.layout}::text, 'UTF8')), 'hex')`,
			setup: rulesPublications.setup,
			bundle: rulesBundles.bytes
		})
		.from(rulesPublications)
		.innerJoin(rulesBundles, eq(rulesBundles.digest, rulesPublications.bundleDigest))
		.where(and(eq(rulesPublications.id, id), isNull(rulesPublications.revokedAt)));
	if (!row) throw new Error('Rules publication unavailable');
	const { game, minPlayers, maxPlayers, runnerDigest, bundleDigest, setupDigest, images } =
		verifyManifest(row);
	const { setup, bundle } = row;
	if (
		sha256(bundle) !== bundleDigest ||
		row.pinDigest !== row.manifest.pinDigest ||
		row.layoutDigest !== row.manifest.layoutDigest ||
		sha256(JSON.stringify(setup)) !== setupDigest ||
		Object.values(setup.art).some(
			({ front, back }) => !Object.hasOwn(images, front) || !Object.hasOwn(images, back)
		)
	)
		throw new Error('Corrupt rules publication');
	return { id, game, minPlayers, maxPlayers, setup, bundle, bundleDigest, runnerDigest };
}

type Match = { roster: string[]; names: string[]; execution: Execution; seed: string };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Lock both links until the conditional write commits: a concurrent close,
// revocation or repointing of the invitation cannot race a move.
async function activePublication(tx: Transaction, privateRoomId: string) {
	const [row] = await tx
		.select(manifestFields)
		.from(privateRooms)
		.innerJoin(rulesPublications, eq(privateRooms.publicationId, rulesPublications.id))
		.where(
			and(
				eq(privateRooms.id, privateRoomId),
				isNotNull(privateRooms.inviteCode),
				isNull(rulesPublications.revokedAt)
			)
		)
		.for('share');
	if (!row) throw new Error('Inactive rules invitation');
	return verifyManifest(row);
}

// Only a committed start or move renews the deadline. Recovery, rejected
// moves and clients holding a connection open cannot keep a match alive.
const unexpired = gt(rulesMatches.expiresAt, sql`now()`);

export async function expireMatches() {
	return db
		.delete(rulesMatches)
		.where(lte(rulesMatches.expiresAt, sql`now()`))
		.returning({ roomId: rulesMatches.roomId, fence: rulesMatches.fence });
}

export async function activeMatches() {
	return db
		.select({
			privateRoomId: rulesMatches.privateRoomId,
			playtestId: sql<string>`${privateRooms.inviteCode}`,
			roomId: rulesMatches.roomId,
			roomName: rulesMatches.roomName
		})
		.from(rulesMatches)
		.innerJoin(
			privateRooms,
			and(
				eq(privateRooms.id, rulesMatches.privateRoomId),
				eq(privateRooms.publicationId, rulesMatches.publicationId)
			)
		)
		.innerJoin(rulesPublications, eq(rulesMatches.publicationId, rulesPublications.id))
		.where(
			and(
				isNotNull(privateRooms.inviteCode),
				unexpired,
				isNotNull(rulesMatches.revision),
				isNull(rulesPublications.revokedAt)
			)
		);
}

export async function claimMatch(
	privateRoomId: string,
	publicationId: string,
	roomId: string,
	roomName: string,
	passwordHash: string | null = null,
	recover = false
): Promise<{ fence: string; passwordHash: string | null; match?: Match } | undefined> {
	return db.transaction(async (tx) => {
		const publication = await activePublication(tx, privateRoomId);
		if (publication.id !== publicationId) throw new Error('Publication mismatch');
		const fence = randomUUID();
		// If the sweep removed a match between enumeration and recovery, do
		// not recreate it as a new, passwordless lobby.
		const eligible = and(
			unexpired,
			eq(rulesMatches.publicationId, publicationId),
			eq(rulesMatches.privateRoomId, privateRoomId),
			eq(rulesMatches.roomName, roomName)
		);
		const [row] = recover
			? await tx
					.update(rulesMatches)
					.set({ fence })
					.where(and(eligible, eq(rulesMatches.roomId, roomId), isNotNull(rulesMatches.revision)))
					.returning()
			: await tx
					.insert(rulesMatches)
					.values({ roomId, roomName, privateRoomId, publicationId, fence, passwordHash })
					.onConflictDoUpdate({ target: rulesMatches.roomId, set: { fence }, setWhere: eligible })
					.returning();
		if (!row && recover) return;
		if (!row) throw new Error('Match publication mismatch');
		const { revision, roster, names, seed, execution } = row;
		if (revision === null && !execution && !roster && !names && seed === null)
			return { fence, passwordHash: row.passwordHash };
		if (
			!roster ||
			!names ||
			names.length !== roster.length ||
			!seed ||
			!execution ||
			execution.checkpoint.state._stateID !== revision ||
			execution.checkpoint.game !== publication.game ||
			execution.checkpoint.state.ctx.numPlayers !== roster.length ||
			new Set(roster).size !== roster.length
		)
			throw new Error('Corrupt saved match');
		return { fence, passwordHash: row.passwordHash, match: { roster, names, seed, execution } };
	});
}

export async function saveMatch(
	roomId: string,
	fence: string,
	expectedRevision: number | null,
	match: Match
): Promise<void> {
	const { roster, names, seed, execution } = match;
	const { game, state } = execution.checkpoint;
	const revision = state._stateID;
	if (
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		(expectedRevision !== null &&
			(!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) ||
		revision !== (expectedRevision === null ? 0 : expectedRevision + 1) ||
		!seed ||
		roster.some((id) => !id) ||
		new Set(roster).size !== roster.length ||
		state.ctx.numPlayers !== roster.length ||
		names.length !== roster.length
	)
		throw new Error('Invalid rules match');
	await db.transaction(async (tx) => {
		const owner = and(eq(rulesMatches.roomId, roomId), eq(rulesMatches.fence, fence));
		const [row] = await tx
			.select({ privateRoomId: rulesMatches.privateRoomId })
			.from(rulesMatches)
			.where(owner);
		if (!row) throw new Error('Match owner conflict');
		const publication = await activePublication(tx, row.privateRoomId);
		if (
			game !== publication.game ||
			roster.length < publication.minPlayers ||
			roster.length > publication.maxPlayers
		)
			throw new Error('Match does not fit publication');
		const [saved] = await tx
			.update(rulesMatches)
			.set({ revision, execution, roster, names, seed, expiresAt: matchExpiry })
			.where(
				and(
					owner,
					unexpired,
					eq(rulesMatches.publicationId, publication.id),
					expectedRevision === null
						? isNull(rulesMatches.revision)
						: and(
								eq(rulesMatches.revision, expectedRevision),
								eq(rulesMatches.seed, seed),
								eq(rulesMatches.roster, roster),
								eq(rulesMatches.names, names)
							)
				)
			)
			.returning({ revision: rulesMatches.revision });
		if (!saved) throw new Error('Match owner or revision conflict');
	});
}

export async function endMatch(roomId: string, fence: string): Promise<void> {
	const [ended] = await db
		.delete(rulesMatches)
		.where(and(eq(rulesMatches.roomId, roomId), eq(rulesMatches.fence, fence)))
		.returning({ id: rulesMatches.roomId });
	if (!ended) throw new Error('Match owner conflict');
}
