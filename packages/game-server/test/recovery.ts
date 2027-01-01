// Integration check against the migrated worktree database. Only generated
// fixture rows are touched. No sandbox execution or uploaded code is needed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { matchMaker } from 'colyseus';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import {
	privateRooms,
	rulesBundles,
	rulesMatches,
	rulesPublications,
	type RulesManifest
} from '@svg-table/db/schema';
import {
	activeMatches,
	claimMatch,
	loadPublication,
	manifestDigest,
	saveMatch,
	sha256
} from '@svg-table/db/rules';
import type { Execution } from '@digitable/rules-runtime';
import { tableLayout, type RulesSetup } from '@svg-table/table/rules';
import { table } from '@digitable/western-cards/setup';
import { PrivateCommandRoom } from '../src/rooms/private-command-room';

// Reply only with the seeded fixture. Verify the actual restore request and
// Colyseus room reconstruction without giving the test service an executor.
async function restore(
	roomId: string,
	privateRoomId: string,
	playtestId: string,
	state: Execution
) {
	const dir = mkdtempSync('test/.restore-');
	process.env.RULES_SOCKET_DIR = dir;
	const broker = createServer({ allowHalfOpen: true }, (peer) => {
		const chunks: Buffer[] = [];
		peer.on('data', (chunk) => chunks.push(chunk));
		peer.on('end', () => {
			const request = Buffer.concat(chunks);
			const offset = 4 + request.readUInt32BE();
			const { requestId, op, inputBytes } = JSON.parse(request.toString('utf8', 4, offset));
			assert.equal(op, 'restore');
			assert.deepEqual(JSON.parse(request.toString('utf8', offset, offset + inputBytes)), {
				checkpoint: state.checkpoint
			});
			const body = Buffer.from(JSON.stringify(state));
			const header = Buffer.from(
				JSON.stringify({
					v: 1,
					requestId,
					status: 'ok',
					inputBytes: body.length,
					attachmentBytes: 0
				})
			);
			const prefix = Buffer.alloc(4);
			prefix.writeUInt32BE(header.length);
			peer.end(Buffer.concat([prefix, header, body]));
		});
	});
	try {
		await once(broker.listen(join(dir, 'play.sock')), 'listening');
		await matchMaker.setup();
		matchMaker.defineRoomType('private_room', PrivateCommandRoom);
		await matchMaker.accept(true);
		const options = { privateRoomId, playtestId, roomName: 'Test', recover: true };
		await matchMaker.handleCreateRoom('private_room', options, undefined, roomId);
		const room = matchMaker.getLocalRoomById(roomId) as PrivateCommandRoom;
		assert.equal(room.state.phase, 'playing');
		assert.deepEqual(
			[...room.state.players.values()].map((p) => p.userId),
			['a', 'b']
		);
		assert.equal(room.metadata.hasPassword, true);
		for (const seat of room.state.seats.values())
			assert.equal(seat.revision, state.checkpoint.state._stateID);
		assert.equal(room.state.seats.size, 2);
	} finally {
		broker.close();
		rmSync(dir, { recursive: true, force: true });
		await matchMaker.gracefullyShutdown();
	}
}

async function recovery() {
	assert.ok(['127.0.0.1', 'localhost'].includes(new URL(process.env.DATABASE_URL!).hostname));
	const fixture = JSON.parse(readFileSync(join(process.argv[2], 'western-cards.json'), 'utf8'));
	const states: Execution[] = fixture.states;
	const id = randomUUID();
	const roomId = randomUUID();
	const bytes = Buffer.from(randomUUID());
	const bundleDigest = sha256(bytes);
	const playtestId = randomUUID();
	const digest = sha256('image');
	const setup: RulesSetup = { gameId: 'western-cards', table: fixture.setup, art: {} };
	for (const { card } of Object.values(setup.table.nodes)) {
		if (card?.definitionId)
			setup.art[card.definitionId] = { width: 63, height: 88, front: digest, back: digest };
	}
	const layout = tableLayout(table);
	process.env.RULES_ENABLED = '1';
	const manifest: RulesManifest = {
		id,
		projectId: null,
		game: setup.gameId,
		version: 1,
		protocol: 1,
		checkpoint: 1,
		minPlayers: 2,
		maxPlayers: 2,
		bundleDigest,
		images: { [digest]: { width: 1, height: 1, size: 5 } },
		background: null,
		checkpointId: randomUUID(),
		pinDigest: sha256('{}'),
		archiveDigest: sha256('archive'),
		setupDigest: sha256(JSON.stringify(setup)),
		layoutDigest: sha256(JSON.stringify(layout)),
		runnerDigest: (process.env.RULES_RUNNER_DIGEST = sha256('runner')),
		builderDigest: (process.env.RULES_BUILDER_DIGEST = sha256('builder'))
	};
	const claim = () => claimMatch(id, id, roomId, 'Test');
	const snapshot = (revision: number) => ({
		roster: ['a', 'b'],
		names: ['A', 'B'],
		seed: 'inspection',
		execution: states[revision]
	});
	try {
		await db.insert(rulesBundles).values({ digest: bundleDigest, bytes });
		await db.insert(rulesPublications).values({
			id,
			manifest,
			manifestDigest: manifestDigest(manifest),
			pin: {},
			projectName: 'Test',
			setup,
			layout,
			bundleDigest
		});
		await db
			.insert(privateRooms)
			.values({ id, publicationId: id, ownerUserId: 'a', inviteCode: playtestId });
		assert.deepEqual((await loadPublication(id)).bundle, bytes);
		const first = await claimMatch(id, id, roomId, 'Test', 'saved-hash');
		await saveMatch(roomId, first.fence, null, snapshot(0));
		const writes = await Promise.allSettled(
			[0, 1].map(() => saveMatch(roomId, first.fence, 0, snapshot(1)))
		);
		assert.equal(writes.filter((w) => w.status === 'fulfilled').length, 1);
		// Simulated process loss between SQL commit and broadcast.
		await restore(roomId, id, playtestId, states[1]);
		const restored = await claim();
		assert.equal(restored.passwordHash, 'saved-hash');
		assert.deepEqual(restored.match, snapshot(1));
		assert.equal(JSON.stringify(restored.match?.execution), JSON.stringify(states[1]));
		await assert.rejects(saveMatch(roomId, first.fence, 1, snapshot(2)));
		await assert.rejects(
			saveMatch(roomId, restored.fence, 1, { ...snapshot(2), roster: ['b', 'a'] })
		);
		const deadline = async () => {
			const [row] = await db
				.select({ expiresAt: rulesMatches.expiresAt })
				.from(rulesMatches)
				.where(eq(rulesMatches.roomId, roomId));
			return row.expiresAt;
		};
		await db
			.update(rulesMatches)
			.set({ expiresAt: sql`now() + interval '1 minute'` })
			.where(eq(rulesMatches.roomId, roomId));
		await saveMatch(roomId, restored.fence, 1, snapshot(2));
		const renewed = await deadline();
		assert.ok(renewed.getTime() > Date.now() + 23 * 3600_000);
		assert.equal((await claimMatch(id, id, randomUUID(), 'Another')).match, undefined);
		const latest = await claim();
		assert.deepEqual(latest.match, snapshot(2));
		assert.deepEqual(await deadline(), renewed);
		const expired = randomUUID();
		const abandoned = await claimMatch(id, id, expired, 'Abandoned');
		await saveMatch(expired, abandoned.fence, null, snapshot(0));
		await db
			.update(rulesMatches)
			.set({ expiresAt: sql`now()` })
			.where(eq(rulesMatches.roomId, expired));
		assert.deepEqual(
			(await activeMatches()).filter((row) => row.privateRoomId === id).map((row) => row.roomId),
			[roomId]
		);
		assert.equal(await claimMatch(id, id, expired, 'Abandoned', null, true), undefined);
		await assert.rejects(saveMatch(expired, abandoned.fence, 0, snapshot(1)));
		assert.equal(await claimMatch(id, id, randomUUID(), 'Gone', null, true), undefined);
		assert.deepEqual(await deadline(), renewed);
		await db
			.update(rulesPublications)
			.set({ revokedAt: new Date() })
			.where(eq(rulesPublications.id, id));
		await assert.rejects(loadPublication(id));
		await assert.rejects(saveMatch(roomId, latest.fence, 2, snapshot(3)));
		console.log('Recovered committed revision; rejected conflicting, fenced and revoked writes.');
	} finally {
		await db.delete(privateRooms).where(eq(privateRooms.id, id));
		await db.delete(rulesPublications).where(eq(rulesPublications.id, id));
		await db.delete(rulesBundles).where(eq(rulesBundles.digest, bundleDigest));
	}
}
void recovery().finally(() => db.$client.end());
