import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Decoder, Encoder } from '@colyseus/schema';
import { createRuntime, type Execution, type Submission } from '@digitable/rules-runtime';
import { validateExecution } from '@digitable/rules-protocol';
import { game } from '@digitable/western-cards/game';
import { table } from '@digitable/western-cards/setup';
import { compileTable } from '@svg-table/table/setup';
import { cardArtwork, type RulesRequest } from '@svg-table/table/rules';
import { BoardGameRoomState } from '../src/sync/schema/MyRoomState';
import { projection } from '../src/sync/runtime';
import { submissions } from '../src/rules/queue';
import { recordTimeline } from '../src/sync/timeline';

function inspect() {
	const csv = readFileSync('../../projects/western-cards/components/western/data.csv', 'utf8');
	const [header, ...rows] = csv.trim().split(/\r?\n/);
	const cards = rows.map((row) => {
		const values = row.split(',');
		const fields = Object.fromEntries(header.split(',').map((name, i) => [name, values[i]]));
		return {
			id: fields.id,
			width: 63,
			height: 88,
			front: `face:${fields.id}`,
			back: 'back',
			fields
		};
	});
	const decks = [{ deckName: 'western', cards }];
	const setup = {
		gameId: game.name,
		table: compileTable(structuredClone(table), decks),
		art: cardArtwork(decks)
	};
	const seed = 'inspection';
	const runtime = createRuntime(game);
	const facts = { setup, game: game.name, numPlayers: 2, seed };
	const room = new BoardGameRoomState();
	const encoder = new Encoder(room);
	const match = projection(setup, room);
	const initial = runtime.initialize({ table: setup.table, numPlayers: 2, seed });
	match.stage(validateExecution(initial, { ...facts, op: 'initialize' }))();
	const timeline = recordTimeline(encoder, match.views);
	function request(seat: string): RulesRequest {
		const { revision, choices } = room.seats.get(seat)!;
		return { revision, id: JSON.parse(choices)[0].id };
	}
	function move(base: Execution, submission: Submission) {
		const next = runtime.move(base.checkpoint as typeof initial.checkpoint, submission);
		assert.ok(next);
		return validateExecution(next, { ...facts, op: 'move', previous: base });
	}
	while (match.execution.checkpoint.state.ctx.phase !== 'inspect') {
		const { ctx, _stateID } = match.execution.checkpoint.state;
		assert.ok(_stateID < 16);
		const seat = ctx.currentPlayer;
		const choice = match.resolve(seat, request(seat), seat)!;
		match.stage(move(match.execution, choice), choice)();
		timeline.record();
	}
	const commits: number[] = [];
	const results: { session: string; request: RulesRequest; result: unknown }[] = [];
	const sender = (session: string) => ({
		session,
		ownsSeat: () => true,
		reply: (request: RulesRequest, result: unknown) => results.push({ session, request, result })
	});
	const host = {
		move: async (base: Execution, submission: Submission) => move(base, submission),
		save: async (base: number) => {
			assert.equal(match.execution.checkpoint.state._stateID, base);
			commits.push(base);
		},
		broadcast: timeline.record,
		recover: () => assert.fail('Unexpected recovery')
	};
	return { host, room, match, setup, timeline, commits, results, sender, request };
}

describe('hosted offer transactions', () => {
	for (const order of [
		['0', '1'],
		['1', '0']
	]) {
		it(`keeps both original inspections in FIFO order: ${order}`, async () => {
			const { host, room, match, timeline, commits, results, sender, request } = inspect();
			const inputs: number[][] = [];
			const queue = submissions(match, {
				...host,
				move: async (base, s) => {
					inputs.push([base.checkpoint.state._stateID, s.revision]);
					return host.move(base, s);
				}
			});
			const first = room.seats.get('0');
			for (const seat of order) {
				const pair = request(seat);
				queue.submit(seat, sender(seat), pair);
				queue.submit(seat, sender(seat), pair);
			}
			await queue.drain();
			assert.deepEqual(inputs, [
				[8, 8],
				[9, 8]
			]);
			assert.deepEqual(
				results.map((r) => [r.session, r.result]),
				[
					[order[0], { committedRevision: 9 }],
					[order[1], { committedRevision: 10 }]
				]
			);
			assert.equal(room.seats.get('0'), first);
			for (const seat of order) {
				const view = new Decoder(new BoardGameRoomState());
				view.decode(timeline.live(seat).bytes);
				assert.deepEqual([...view.state.seats.keys()], [seat]);
				assert.equal(view.state.faces.size, 5);
				const other = order.find((id) => id !== seat)!;
				assert.ok(!new TextDecoder().decode(timeline.live(seat).bytes).includes(request(other).id));
			}
			const [a, b] = order.map(request);
			queue.submit(order[0], sender(order[0]), a);
			await queue.drain();
			queue.submit(order[1], sender(order[1]), b);
			await queue.drain();
			assert.deepEqual(commits, [8, 9, 10, 11]);
			assert.notEqual(match.execution.checkpoint.state.ctx.phase, 'inspect');
			queue.submit(order[0], sender(order[0]), a);
			assert.deepEqual(results.at(-1)?.result, { code: 'expired' });
		});
	}

	it('discards an invalid last seat without mutating either filtered view and releases the queue', async () => {
		const { host, match, timeline, commits, results, sender, request } = inspect();
		const before = ['0', '1'].map((id) => timeline.live(id).bytes);
		const first = request('0');
		const queue = submissions(match, {
			...host,
			move: async (base, s) => {
				const value = await host.move(base, s);
				if (s.seat === '0' && !commits.length) {
					value.seats['1'].actions[0].args = [
						{ type: 'select', label: 'bad', cardIds: ['unavailable'] }
					];
				}
				return value;
			}
		});
		queue.submit('0', sender('0'), first);
		await queue.drain();
		assert.deepEqual(results[0].result, { code: 'unavailable' });
		assert.deepEqual(
			['0', '1'].map((id) => timeline.live(id).bytes),
			before
		);
		queue.submit('1', sender('1'), request('1'));
		queue.submit('0', sender('0'), first);
		await queue.drain();
		assert.deepEqual(commits, [8, 9]);
	});

	it('cancels a replaced connection in flight and never revives its offer after recovery', async () => {
		const { host, match, setup, commits, results, sender, request } = inspect();
		const queue = submissions(match, {
			...host,
			move: async (base, s) => {
				if (s.seat === '0') queue.cancel('old');
				return host.move(base, s);
			}
		});
		const first = request('0');
		queue.submit('0', sender('old'), first);
		queue.submit('1', sender('other'), request('1'));
		await queue.drain();
		assert.deepEqual(commits, [8]);
		assert.deepEqual(
			results.map((r) => r.session),
			['other']
		);
		const room = new BoardGameRoomState();
		new Encoder(room);
		const restored = projection(setup, room);
		restored.stage(structuredClone(match.execution))();
		assert.equal(restored.resolve('0', first, 'new'), undefined);
	});

	it('stops both seats on an ambiguous write and never guesses the durable revision', async () => {
		const { host, match, sender, request, results } = inspect();
		const before = match.execution;
		const recovered: (Execution | undefined)[] = [];
		let saves = 0;
		const queue = submissions(match, {
			...host,
			save: async () => {
				saves++;
				throw new Error('lost commit response');
			},
			recover: (value) => recovered.push(value)
		});
		for (const seat of ['0', '1']) queue.submit(seat, sender(seat), request(seat));
		await queue.drain();
		assert.equal(match.execution, before);
		assert.equal(saves, 1);
		assert.deepEqual(recovered, [undefined]);
		assert.deepEqual(results, []);
	});

	it('recovers the durable revision without broadcasting a partially applied graph', async () => {
		const { host, room, match, commits, sender, request } = inspect();
		let recovered: Execution | undefined;
		let sent = 0;
		const queue = submissions(match, {
			...host,
			broadcast: () => sent++,
			recover: (value) => {
				recovered = value;
			}
		});
		Object.defineProperty(room.seats.get('1')!, 'revision', {
			set() {
				throw new Error('injected');
			}
		});
		for (const id of ['0', '1']) queue.submit(id, sender(id), request(id));
		await queue.drain();
		assert.deepEqual(commits, [8]);
		assert.equal(sent, 0);
		assert.equal(recovered?.checkpoint.state._stateID, 9);
	});
});
