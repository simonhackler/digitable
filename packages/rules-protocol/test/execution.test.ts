import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Execution } from '@digitable/rules-runtime';
import type { TableNode } from '@svg-table/table';
import type { RulesSetup } from '@svg-table/table/rules';
import { parseJson, validateExecution } from '../src';

function card(id: string, definitionId = 'ace'): TableNode {
	return { id, x: 0, y: 0, card: { definitionId } };
}

function container(id: string, ...children: string[]): TableNode {
	return { id, x: 0, y: 0, container: { children } };
}

// A pinned pile, a detached spent card, a new copy, and a private hand.
// The second player can select the public copy but cannot see the hand.
function fixture(numPlayers = 2) {
	const setup: RulesSetup = {
		gameId: 'fixture',
		art: {
			ace: { width: 63, height: 88, front: 'ace', back: 'back' },
			king: { width: 63, height: 88, front: 'king', back: 'back' }
		},
		table: {
			rootId: 'root',
			bindings: { draw: 'pile', target: 'slot' },
			nodes: {
				root: container('root', 'pile', 'slot'),
				pile: {
					...container('pile', 'ace', 'king'),
					stack: { persistent: true },
					deckName: 'deck'
				},
				ace: card('ace'),
				king: card('king', 'king'),
				slot: { ...container('slot'), slot: { mode: 'free' } }
			}
		}
	};
	const table = structuredClone(setup.table);
	const { nodes } = table;
	nodes.pile.container!.children.pop();
	nodes.root.container!.children.push('hand');
	nodes.hand = { ...container('hand', 'mine'), hand: { owner: '0' } };
	nodes.mine = card('mine', 'king');
	nodes.copy = card('copy');
	nodes.slot.container!.children.push('copy');
	const playOrder = Array.from({ length: numPlayers }, (_, i) => String(i));
	const ctx = {
		numPlayers,
		playOrder,
		currentPlayer: '0',
		playOrderPos: 0,
		phase: 'inspect',
		turn: 1,
		numMoves: 0,
		activePlayers: Object.fromEntries(playOrder.map((seat) => [seat, 'waiting'])),
		_activePlayersNumMoves: Object.fromEntries(playOrder.map((seat) => [seat, 0])),
		_activePlayersMinMoves: null,
		_activePlayersMaxMoves: null,
		_prevActivePlayers: [],
		_nextActivePlayers: null
	};
	const random = { seed: 'host', prngstate: { c: 123, s0: 0.125, s1: 0.25, s2: 0.5 } };
	const state = {
		G: { table, spent: ['king'] },
		ctx,
		_stateID: 0,
		_undo: [],
		_redo: [],
		plugins: { random: { data: random }, events: { data: {} }, log: { data: {} } }
	};
	const play = { type: 'play', cardId: 'mine', targetNodeId: 'slot' };
	const select = { type: 'select', label: 'Choose', cardIds: ['copy'] };
	const seats: Execution['seats'] = {};
	for (const seat of playOrder) seats[seat] = { policy: { status: 'Waiting' }, actions: [] };
	seats[0].actions.push({ move: 'pick', args: [play] });
	seats[1].policy.faceUp = ['copy'];
	seats[1].actions.push(
		{ move: 'look', args: [], ignoreStaleStateID: true },
		{ move: 'choose', args: [select] }
	);
	const value = { checkpoint: { version: 1, game: 'fixture', state }, seats };
	const facts = { game: 'fixture', seed: 'host', numPlayers, setup, op: 'initialize' as const };
	return { value, facts, state, random, ctx, table, nodes, seats, play, select };
}

describe('host facts and checkpoints', () => {
	test('preflight discovers a name; a move advances exactly once and preserves eliminated seats', () => {
		const { value, facts, state, ctx, seats } = fixture();
		const previous = validateExecution(parseJson(Buffer.from(JSON.stringify(value))), {
			...facts,
			game: ''
		});
		const move = { ...facts, op: 'move' as const, previous };
		assert.throws(() => validateExecution(value, move));
		state._stateID = 2;
		assert.throws(() => validateExecution(value, move));
		state._stateID = 1;
		ctx.playOrder.pop();
		delete ctx.activePlayers[1];
		delete ctx._activePlayersNumMoves[1];
		seats[1].actions = [];
		assert.deepEqual(validateExecution(value, move).seats[1], seats[1]);
		delete seats[1];
		assert.throws(() => validateExecution(value, move));
		assert.equal(previous.checkpoint.state._stateID, 0);
		assert.equal(previous.seats[1].actions.length, 2);
	});

	test('restore retains the original object and checks private state, policies and actions', () => {
		const { value, facts } = fixture();
		const previous = validateExecution(value, facts);
		const restore = { ...facts, op: 'restore' as const, previous };
		const reordered = structuredClone({ seats: value.seats, checkpoint: value.checkpoint });
		assert.equal(validateExecution(reordered, restore), previous);
		for (const change of [
			(v: typeof value) => v.checkpoint.state.G.spent.pop(),
			(v: typeof value) => v.checkpoint.state._stateID++,
			(v: typeof value) => (v.seats[1].policy.status = 'Changed'),
			(v: typeof value) => v.seats[1].actions.reverse()
		]) {
			const altered = structuredClone(value);
			change(altered);
			assert.throws(() => validateExecution(altered, restore));
		}
	});

	test('a retained copy cannot switch to another approved face', () => {
		const { value, facts, state, nodes } = fixture();
		const previous = validateExecution(structuredClone(value), facts);
		state._stateID++;
		nodes.copy.card!.definitionId = 'king';
		assert.throws(() => validateExecution(value, { ...facts, op: 'move', previous }));
	});
});

const hostile: Record<string, (f: ReturnType<typeof fixture>) => void> = {
	'unknown envelope field': ({ value }) => Object.assign(value, { room: 'foreign' }),
	'wrong game': ({ value }) => (value.checkpoint.game = 'another'),
	'wrong checkpoint version': ({ value }) => value.checkpoint.version++,
	'nonzero initialization revision': ({ state }) => state._stateID++,
	'forged player count': ({ ctx }) => ctx.numPlayers++,
	'extra seat': ({ seats }) => (seats[2] = seats[1]),
	'duplicate play order': ({ ctx }) => (ctx.playOrder[1] = '0'),
	'wrong current player': ({ ctx }) => (ctx.currentPlayer = '1'),
	'unknown stage owner': ({ ctx }) => (ctx.activePlayers[2] = 'waiting'),
	'negative moves': ({ ctx }) => (ctx._activePlayersNumMoves[1] = -1),
	'invalid phase': ({ ctx }) => Object.assign(ctx, { phase: {} }),
	'forged winner': ({ ctx, seats }) => {
		seats[0].actions = seats[1].actions = [];
		Object.assign(ctx, { gameover: { winner: '7' } });
	},
	'replaced seed': ({ random }) => (random.seed = 'worker'),
	'invalid RNG carry': ({ random }) => (random.prngstate.c = 2091639),
	'invalid RNG fraction': ({ random }) => (random.prngstate.s2 = 1),
	'unknown plugin': ({ state }) => Object.assign(state.plugins, { extra: { data: {} } }),
	'non-finite private value': ({ state }) => Object.assign(state.G, { score: Infinity }),
	'changed root': ({ table }) => (table.rootId = 'slot'),
	'rebound setup variable': ({ table }) => (table.bindings!.target = 'pile'),
	'mismatched node ID': ({ nodes }) => (nodes.mine.id = 'ace'),
	'missing child': ({ nodes }) => nodes.slot.container!.children.push('absent'),
	'duplicate parent': ({ nodes }) => nodes.slot.container!.children.push('mine'),
	'root cycle': ({ nodes }) => nodes.slot.container!.children.push('root'),
	'disconnected cycle': ({ nodes }) => {
		nodes.a = container('a', 'b');
		nodes.b = container('b', 'a');
	},
	'nested private hand': ({ nodes }) => {
		nodes.nested = { ...container('nested'), hand: { owner: '1' } };
		nodes.hand.container!.children.push('nested');
	},
	'unknown hand owner': ({ nodes }) => (nodes.hand.hand!.owner = '2'),
	'card acting as container': ({ nodes }) => (nodes.mine.container = { children: [] }),
	'capacity overflow': ({ nodes }) => {
		nodes.slot.container!.capacity = 1;
		nodes.slot.container!.children.push('king');
	},
	'oversized geometry': ({ nodes }) => (nodes.slot.x = 100_001),
	'unknown definition on detached card': ({ nodes }) => (nodes.extra = card('extra', 'ghost')),
	'worker artwork': ({ nodes }) =>
		Object.assign(nodes.copy.card!, { front: 'https://other.invalid' }),
	'oversized status on last seat': ({ seats }) => (seats[1].policy.status = '😀'.repeat(257)),
	'other hand reveal': ({ seats }) => (seats[1].policy.faceUp = ['mine']),
	'pile reveal': ({ seats }) => (seats[1].policy.faceUp = ['ace']),
	'conflicting reveal and hide': ({ seats }) => (seats[1].policy.hidden = ['copy']),
	'unprojected selection': ({ select }) => (select.cardIds = ['king']),
	'other hand selection': ({ select }) => (select.cardIds = ['mine']),
	'unknown play target': ({ play }) => (play.targetNodeId = 'ghost'),
	'private play target': ({ play }) => (play.targetNodeId = 'hand'),
	'arbitrary arguments': ({ seats }) => seats[1].actions[0].args.push({ secret: 'private' }),
	'extra selection fields': ({ select }) => Object.assign(select, { secret: true }),
	'nonboolean stale flag': ({ seats }) =>
		Object.assign(seats[1].actions[0], { ignoreStaleStateID: 'yes' }),
	'oversized combined choice label': ({ seats }) => (seats[1].actions[1].label = 'x'.repeat(1024))
};

describe('hostile executions', () => {
	for (const [name, change] of Object.entries(hostile)) {
		test(name, () => {
			const f = fixture();
			change(f);
			assert.throws(() => validateExecution(f.value, f.facts));
		});
	}
});

describe('projection and next-request budgets', () => {
	test('limits fan-out on the last seat to 256 offers', () => {
		const { seats, facts, value } = fixture();
		seats[1].actions = Array.from({ length: 256 }, (_, i) => ({ move: `pick${i}`, args: [] }));
		validateExecution(value, facts);
		seats[1].actions.push({ move: 'another', args: [] });
		assert.throws(() => validateExecution(value, facts));
	});

	test('counts detached cards towards the 4096 node limit', () => {
		const { nodes, value, facts } = fixture();
		for (let i = Object.keys(nodes).length; i < 4096; i++) nodes[i] = card(String(i));
		validateExecution(value, facts);
		nodes.extra = card('extra');
		assert.throws(() => validateExecution(value, facts));
	});

	test('charges repeated public faces for every seat', () => {
		const { nodes, value, facts } = fixture(20);
		nodes.copy.faceUp = true;
		facts.setup.art.ace.front = 'a'.repeat(2 * 1024 * 1024);
		assert.throws(() => validateExecution(value, facts));
		nodes.copy.faceUp = false;
		validateExecution(value, facts);
	});

	test('charges a shared face once per visible instance within a seat', () => {
		const { nodes, value, facts } = fixture();
		facts.setup.art.ace.front = 'a'.repeat(2 * 1024 * 1024);
		for (const id of ['one', 'two', 'three']) {
			nodes[id] = card(id);
			nodes.hand.container!.children.push(id);
		}
		validateExecution(value, facts);
		nodes.four = card('four');
		nodes.hand.container!.children.push('four');
		assert.throws(() => validateExecution(value, facts));
	});

	test('a valid result frame must still fit inside the next runner envelope', () => {
		const { state, value, facts } = fixture();
		const deep = '['.repeat(60) + '0' + ']'.repeat(60);
		Object.assign(state.G, { private: JSON.parse(deep) });
		const parsed = parseJson(Buffer.from(JSON.stringify(value)));
		assert.throws(() => validateExecution(parsed, facts));
	});
});
