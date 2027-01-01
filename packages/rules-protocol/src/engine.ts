import type { Execution } from '@digitable/rules-runtime';
import { check } from './json';
import { id, ids, integer, list, record, shape, text } from './schema';

type State = Execution['checkpoint']['state'];

function plugins(value: unknown, seed?: string | number, previous?: State) {
	shape(value, ['random', 'log', 'events']);
	for (const plugin of [value.log, value.events]) {
		shape(plugin, ['data']);
		shape(plugin.data, []);
	}
	shape(value.random, ['data']);
	const { data } = value.random;
	shape(data, ['seed'], ['prngstate']);
	if (typeof data.seed !== 'number') text(data.seed);
	if (seed !== undefined) check(data.seed === seed);
	if (previous) {
		const prior = previous.plugins.random.data;
		check(data.seed === prior.seed && (!prior.prngstate || data.prngstate));
	}
	// A game that has not used random yet has just the seed. Alea's three
	// fractions are multiples of 2^-32, and its carry is below the multiplier.
	const rng = data.prngstate;
	if (rng === undefined) return;
	shape(rng, ['c', 's0', 's1', 's2']);
	integer(rng.c, 0, 2091638);
	for (const s of [rng.s0, rng.s1, rng.s2])
		check(typeof s === 'number' && s >= 0 && s < 1 && Number.isInteger(s * 2 ** 32));
}

const activeFields = [
	'activePlayers',
	'_activePlayersMinMoves',
	'_activePlayersMaxMoves',
	'_activePlayersNumMoves'
];

function activePlayers(value: Record<string, unknown>, order: Set<string>) {
	record(value._activePlayersNumMoves);
	if (value.activePlayers !== null) {
		record(value.activePlayers);
		check(Object.keys(value.activePlayers).length > 0);
		for (const [seat, stage] of Object.entries(value.activePlayers)) {
			check(order.has(seat) && Object.hasOwn(value._activePlayersNumMoves, seat));
			if (stage !== null) id(stage);
		}
	}
	for (const key of activeFields.slice(1)) {
		const counters = value[key];
		if (counters === null && key !== '_activePlayersNumMoves') continue;
		record(counters);
		for (const [seat, count] of Object.entries(counters)) {
			// A seat that ended its stage can still have a counter.
			check(order.has(seat));
			integer(count);
		}
	}
}

function nextPlayers(value: unknown, order: Set<string>) {
	if (Array.isArray(value)) {
		ids(value, order.size);
		check(value.every((seat) => order.has(seat)));
		return;
	}
	const limits = ['minMoves', 'maxMoves', 'moveLimit'];
	shape(value, [], ['currentPlayer', 'others', 'all', 'value', 'next', 'revert', ...limits]);
	for (const key of limits) if (value[key] !== undefined) integer(value[key]);
	if (value.revert !== undefined) check(typeof value.revert === 'boolean');
	if (value.next !== undefined) nextPlayers(value.next, order);
	const stages = [value.currentPlayer, value.others, value.all];
	if (value.value !== undefined) {
		record(value.value);
		for (const [seat, stage] of Object.entries(value.value)) {
			check(order.has(seat));
			stages.push(stage);
		}
	}
	for (const stage of stages) {
		if (stage === undefined || stage === null) continue;
		if (typeof stage === 'string') {
			id(stage);
			continue;
		}
		shape(stage, [], ['stage', ...limits]);
		if (stage.stage !== undefined && stage.stage !== null) id(stage.stage);
		for (const key of limits) if (stage[key] !== undefined) integer(stage[key]);
	}
}

function context(ctx: unknown, seats: Set<string>) {
	shape(
		ctx,
		[
			'numPlayers',
			'playOrder',
			'playOrderPos',
			'currentPlayer',
			'turn',
			'phase',
			'numMoves',
			...activeFields,
			'_prevActivePlayers',
			'_nextActivePlayers'
		],
		['gameover']
	);
	check(ctx.numPlayers === seats.size);
	ids(ctx.playOrder, seats.size);
	check(ctx.playOrder.every((seat) => seats.has(seat)));
	integer(ctx.playOrderPos, 0, ctx.playOrder.length - 1);
	check(ctx.currentPlayer === ctx.playOrder[ctx.playOrderPos]);
	integer(ctx.turn, 1);
	integer(ctx.numMoves);
	if (ctx.phase !== null) id(ctx.phase);
	const order = new Set(ctx.playOrder);
	activePlayers(ctx, order);
	list(ctx._prevActivePlayers, 64);
	for (const prev of ctx._prevActivePlayers) {
		shape(prev, activeFields);
		activePlayers(prev, order);
	}
	if (ctx._nextActivePlayers !== null) nextPlayers(ctx._nextActivePlayers, order);
	if (ctx.gameover !== undefined && ctx.gameover !== true) {
		record(ctx.gameover);
		if (ctx.gameover.winner !== undefined) {
			id(ctx.gameover.winner);
			check(seats.has(ctx.gameover.winner));
		}
		if (ctx.gameover.draw !== undefined) check(typeof ctx.gameover.draw === 'boolean');
	}
}

function log(value: unknown, revision: number, seats: Set<string>) {
	list(value, 256);
	for (const entry of value) {
		shape(entry, ['action', '_stateID', 'turn', 'phase'], ['redact', 'automatic', 'metadata']);
		check(entry._stateID === Math.max(0, revision - 1));
		integer(entry.turn);
		if (entry.phase !== null) id(entry.phase);
		if (entry.redact !== undefined) check(typeof entry.redact === 'boolean');
		if (entry.automatic !== undefined) check(typeof entry.automatic === 'boolean');
		shape(entry.action, ['type', 'payload']);
		const { type, payload } = entry.action;
		check(type === 'MAKE_MOVE' || type === 'GAME_EVENT');
		shape(payload, ['type'], ['args', 'playerID']);
		id(payload.type);
		if (type === 'MAKE_MOVE' || payload.playerID !== undefined) {
			id(payload.playerID);
			check(seats.has(payload.playerID));
		}
		if (type === 'MAKE_MOVE') list(payload.args, 1);
	}
}

export function validateState(
	value: unknown,
	seats: Set<string>,
	revision: number,
	seed?: string | number,
	previous?: State
): asserts value is State {
	shape(value, ['G', 'ctx', 'plugins', '_undo', '_redo', '_stateID'], ['deltalog']);
	integer(value._stateID);
	check(value._stateID === revision);
	list(value._undo, 0);
	list(value._redo, 0);
	record(value.G);
	context(value.ctx, seats);
	plugins(value.plugins, seed, previous);
	if (value.deltalog !== undefined) log(value.deltalog, revision, seats);
}
