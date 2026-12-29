import type { LegalAction, State } from 'boardgame.io';
import type { TableState } from '@svg-table/table';
import type { SeatPolicy, TableGame, TableGameState } from './contract';
import { createEngine } from './engine';

export type * from './contract';
export { createEngine };

// Private execution data. The host projects it for players; neither checkpoints
// nor action arguments are client messages.
export type Checkpoint<G extends TableGameState = TableGameState> = {
	version: 1;
	game: string;
	state: State<G>;
};
type OfferedAction = LegalAction & { label?: string; ignoreStaleStateID?: boolean };
export type Execution<G extends TableGameState = TableGameState> = {
	checkpoint: Checkpoint<G>;
	seats: Record<string, { policy: SeatPolicy; actions: OfferedAction[] }>;
};
export type Start = { table: TableState; numPlayers: number; seed?: string | number };
export type Submission = { revision: number; seat: string; action: LegalAction };
export type RulesRuntime<G extends TableGameState> = {
	initialize(start: Start): Execution<G>;
	restore(checkpoint: Checkpoint<G>): Execution<G>;
	move(checkpoint: Checkpoint<G>, submission: Submission): Execution<G> | null;
};

// Normalize optional fields the same way on both sides of a JSON transport.
// Fail on values that would silently turn into null, disappear or lose their type.
function snapshot<T>(value: T): T {
	return JSON.parse(
		JSON.stringify(value, function (key, entry: unknown) {
			// JSON.stringify calls toJSON (e.g. Date) before its replacer.
			const original = this[key];
			if (
				(original !== entry && typeof original === 'object') ||
				(typeof entry === 'number' && !Number.isFinite(entry)) ||
				typeof entry === 'function' ||
				typeof entry === 'symbol' ||
				(entry === undefined && Array.isArray(this)) ||
				(entry !== null &&
					typeof entry === 'object' &&
					!Array.isArray(entry) &&
					Object.getPrototypeOf(entry) !== Object.prototype &&
					Object.getPrototypeOf(entry) !== null)
			)
				throw new Error(`Not JSON-serializable: ${key}`);
			return entry;
		})
	);
}

// Object key order can change in transit. Array positions are significant.
function sameJson(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every(
			(key) =>
				Object.hasOwn(right, key) && sameJson(Reflect.get(left, key), Reflect.get(right, key))
		)
	);
}

export function createRuntime<G extends TableGameState>(game: TableGame<G>): RulesRuntime<G> {
	if (typeof game.playerView !== 'function')
		throw new Error('Add a player view for table play, or use Preview to test the rules alone.');
	const engine = createEngine({ ...game, disableUndo: true });
	const name = game.name ?? 'default';

	function describe(state: State<G>): Execution<G> {
		const { G, ctx } = state;
		if (!G?.table)
			throw new Error(
				'Game setup must return a table to play on. Use Preview for logic-only games.'
			);
		const seats: Execution['seats'] = {};
		// Seat ownership outlives removal from the turn order.
		for (let i = 0; i < ctx.numPlayers; i++) {
			const seat = String(i);
			seats[seat] = {
				policy: game.playerView({ G, ctx, playerID: seat }),
				actions: engine.inspect(state, seat).actions
			};
		}
		return snapshot({ checkpoint: { version: 1, game: name, state }, seats });
	}

	function initialize({ table, numPlayers, seed }: Start) {
		return describe(engine.initialize(numPlayers, table, seed));
	}

	function read(checkpoint: Checkpoint<G>) {
		const { state } = checkpoint;
		if (
			checkpoint.version !== 1 ||
			checkpoint.game !== name ||
			!Number.isSafeInteger(state?._stateID) ||
			state._stateID < 0 ||
			!Number.isSafeInteger(state.ctx?.numPlayers) ||
			state.ctx.numPlayers < (game.minPlayers ?? 1) ||
			state.ctx.numPlayers > (game.maxPlayers ?? Infinity) ||
			state.plugins?.random?.data?.seed === undefined
		)
			throw new Error('Incompatible rules checkpoint');
		// Never pass the host's committed objects to a game callback.
		return structuredClone(state);
	}

	function restore(checkpoint: Checkpoint<G>) {
		return describe(read(checkpoint));
	}

	function move(checkpoint: Checkpoint<G>, { revision, seat, action }: Submission) {
		const state = read(checkpoint);
		if (!Number.isSafeInteger(revision) || revision < 0 || revision > state._stateID) return null;
		if (!state.ctx.playOrder.includes(seat)) return null;
		// Only the currently scoped move can opt in, never the submitted action.
		const { actions } = engine.inspect(state, seat);
		const offered = actions.find((a) => a.move === action.move && sameJson(a.args, action.args));
		if (!offered || (revision !== state._stateID && !offered.ignoreStaleStateID)) return null;
		const next = engine.move(state, seat, offered);
		return next && describe(next);
	}

	return { initialize, restore, move };
}
