import type { Game, LegalAction, State } from 'boardgame.io';
import { allowsStaleStateID, getAvailableMoves, getLegalActions } from 'boardgame.io/core';
import { CreateGameReducer, InitializeGame, ProcessGameConfig } from 'boardgame.io/internal';

// Logic Preview also supports games without a table and moves with free-form inputs.
export function createEngine<G>(source: Game<G>) {
	// boardgame.io fills in defaults and wraps hooks on phase and turn objects.
	// Keep these writes out of the authored module shared by multiple matches.
	const game = ProcessGameConfig({
		...source,
		turn: { ...source.turn },
		phases: Object.fromEntries(
			Object.entries(source.phases ?? {}).map(([name, phase]) => [
				name,
				{ ...phase, turn: phase.turn && { ...phase.turn } }
			])
		)
	});
	const reducer = CreateGameReducer({ game, isClient: false });

	function initialize(numPlayers: number, setupData: unknown, seed = source.seed): State<G> {
		if (
			!Number.isSafeInteger(numPlayers) ||
			numPlayers < (game.minPlayers ?? 1) ||
			numPlayers > (game.maxPlayers ?? Infinity)
		)
			throw new Error('Invalid player count');
		return InitializeGame({
			game: { ...game, seed },
			numPlayers,
			setupData: structuredClone(setupData)
		});
	}

	function inspect({ G, ctx }: State<G>, seat: string) {
		const available = getAvailableMoves(game, ctx, seat);
		const moves = Object.entries(available).map(([name, value]) => {
			const config = typeof value === 'function' ? undefined : value;
			return {
				name,
				label: config?.metadata?.label || name,
				inputs: Object.entries(config?.inputs ?? {}),
				enumerated: !!config?.enumerate
			};
		});
		const actions = getLegalActions(game, G, ctx, seat).map((action) => {
			const config = available[action.move];
			const label = typeof config === 'object' ? config.metadata?.label : undefined;
			return { ...action, label, ignoreStaleStateID: allowsStaleStateID(config) || undefined };
		});
		return { moves, actions };
	}

	function move(state: State<G>, seat: string, action: LegalAction): State<G> | null {
		const next = reducer(state, {
			type: 'MAKE_MOVE',
			payload: { type: action.move, playerID: seat, args: action.args }
		});
		if (next.transients?.error || next._stateID !== state._stateID + 1) return null;
		return next;
	}

	return { initialize, inspect, move };
}
