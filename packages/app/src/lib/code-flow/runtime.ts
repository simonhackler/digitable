import type { Game, LegalAction } from 'boardgame.io';
import * as core from 'boardgame.io/core';
import { CreateGameReducer, InitializeGame } from 'boardgame.io/internal';
import * as table from '@svg-table/table';
import * as setup from '@svg-table/table/setup';
import type { PreviewTable } from './preview-table';
import type { Command, Snapshot } from './sandbox';
import { Encoder } from '@colyseus/schema';
import { BoardGameRoomState, Player } from 'boardgame-server/src/sync/schema/MyRoomState';
import { register } from 'boardgame-server/src/sync/runtime';
import type { TableGame, TableGameState } from 'boardgame-server/src/rules/contract';
import type { RulesSetup } from '@svg-table/table/rules';

type Loader = (exports: Record<string, Game>, require: (id: string) => unknown) => void;
type Options = { preview?: PreviewTable; playerCount?: number; physical?: RulesSetup };

// Runs only inside the disposable worker. Keep the reducer, game functions and
// enumerated arguments here; the editor gets a player view and labeled options.
export function run(load: Loader, { preview, playerCount, physical }: Options) {
	const exports: Record<string, Game> = {};
	load(exports, (id) => {
		if (id === 'boardgame.io/core') return core;
		if (id === 'boardgame.io') return { TurnOrder: core.TurnOrder };
		if (id === '@svg-table/table') return table;
		if (id === '@svg-table/table/setup') return setup;
		if (id === './setup/setup.generated' && preview) return preview.generated;
		throw new Error(`Cannot load ${id} in a local playtest.`);
	});
	const game =
		exports.default ??
		exports.game ??
		Object.values(exports).find(
			(value) =>
				value &&
				typeof value === 'object' &&
				(value.phases || value.moves || value.turn || value.setup)
		);
	if (!game) throw new Error('Export your boardgame.io game as default or as game.');
	const minPlayers = game.minPlayers ?? 2;
	const maxPlayers = game.maxPlayers ?? minPlayers;
	const numPlayers = playerCount ?? minPlayers;
	if (physical) return runTable(game as TableGame<TableGameState>, physical, numPlayers);
	const reducer = CreateGameReducer({ game, isClient: false });
	let state = InitializeGame({ game, numPlayers, setupData: preview?.setupData });
	let seat = '';
	let actions: LegalAction[];

	function describe(arg: unknown): string {
		if (typeof arg === 'string') {
			const definition = state.G?.table?.nodes?.[arg]?.card?.definitionId;
			return preview?.labels.get(definition ?? arg) ?? arg;
		}
		if (
			arg &&
			typeof arg === 'object' &&
			'type' in arg &&
			arg.type === 'select' &&
			'label' in arg &&
			typeof arg.label === 'string'
		)
			return arg.label;
		if (
			preview &&
			arg &&
			typeof arg === 'object' &&
			'cardId' in arg &&
			typeof arg.cardId === 'string'
		) {
			const label = describe(arg.cardId);
			const cell =
				'targetNodeId' in arg && typeof arg.targetNodeId === 'string'
					? arg.targetNodeId.match(/:cell:(\d+)$/)
					: null;
			return cell ? `${label} · Position ${Number(cell[1]) + 1}` : label;
		}
		return JSON.stringify(arg);
	}

	function update(rejected = false) {
		const { G, ctx } = state;
		const active = ctx.activePlayers ? Object.keys(ctx.activePlayers) : [ctx.currentPlayer];
		if (!active.includes(seat)) seat = active[0] ?? ctx.currentPlayer;
		const moves = core.getAvailableMoves(game, ctx, seat);
		actions = core.getLegalActions(game, G, ctx, seat);
		const choices = Object.entries(moves).map(([name, value]) => {
			const config = typeof value === 'function' ? undefined : value;
			return {
				name,
				label: config?.metadata?.label || name,
				inputs: Object.entries(config?.inputs ?? {}),
				options: config?.enumerate
					? actions.flatMap((action, id) =>
							action.move === name ? [{ id, label: action.args.map(describe).join(' · ') }] : []
						)
					: null
			};
		});
		const view = game.playerView ? game.playerView({ G, ctx, playerID: seat }) : G;
		postMessage({
			seat,
			minPlayers,
			maxPlayers,
			numPlayers,
			active,
			choices,
			rejected,
			view:
				JSON.stringify(
					view,
					(_, value) => (typeof value === 'string' ? describe(value) : value),
					2
				) ?? '',
			phase: ctx.phase,
			stage: ctx.activePlayers?.[seat],
			turn: ctx.turn,
			result: JSON.stringify(ctx.gameover)
		} satisfies Snapshot);
	}

	self.onmessage = ({ data }: MessageEvent<Command>) => {
		if ('seat' in data) {
			seat = data.seat;
			update();
			return;
		}
		const action = 'id' in data ? actions[data.id] : data;
		const next = reducer(state, {
			type: 'MAKE_MOVE',
			payload: { type: action.move, args: action.args, playerID: seat }
		});
		const rejected = !!next.transients?.error || next._stateID !== state._stateID + 1;
		if (!rejected) state = next;
		update(rejected);
	};
	update();
}

function runTable(game: TableGame<TableGameState>, setup: RulesSetup, count: number) {
	if (!game.playerView)
		throw new Error('Add a player view for table play, or use Preview to test the rules alone.');
	const room = new BoardGameRoomState();
	room.minPlayers = game.minPlayers ?? count;
	room.maxPlayers = game.maxPlayers ?? count;
	const encoder = new Encoder(room);
	for (let i = 0; i < count; i++)
		room.players.set(String(i), new Player(String(i), `Player ${i + 1}`));
	const rules = register(game)(setup, count, room);
	const active = () => [...room.seats.values()].filter((s) => s.active).map((s) => s.seat);
	let seat = active()[0] ?? '0';

	function publish(full: boolean) {
		const view = rules.views.get(seat)!;
		const it = { offset: 0 };
		if (full) encoder.encodeAll(it);
		else encoder.encode(it);
		const bytes = full
			? encoder.encodeAllView(view, it.offset, it)
			: encoder.encodeView(view, it.offset, it);
		// Copy only the encoded range. The encoder reuses its buffer across seats.
		postMessage({ full, bytes: bytes.slice(), seat, active: active() });
		encoder.discardChanges();
		// Inactive perspectives always resume from a fresh full state.
		for (const perspective of rules.views.values()) perspective.changes.clear();
	}
	self.onmessage = ({ data }) => {
		if ('seat' in data && rules.views.has(data.seat)) {
			seat = data.seat;
			publish(true);
			return;
		}
		if (!rules.submit(seat, data, seat)) return postMessage({ rejected: true });
		publish(false);
	};
	publish(true);
}
