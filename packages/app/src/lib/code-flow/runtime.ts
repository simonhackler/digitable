import type { Game, LegalAction } from 'boardgame.io';
import * as core from 'boardgame.io/core';
import {
	createEngine,
	createRuntime,
	type TableGame,
	type TableGameState
} from '@digitable/rules-runtime';
import * as table from '@svg-table/table';
import * as setup from '@svg-table/table/setup';
import type { PreviewTable } from './preview-table';
import type { Command, Snapshot } from './sandbox';
import { Encoder } from '@colyseus/schema';
import { BoardGameRoomState, Player } from 'boardgame-server/src/sync/schema/MyRoomState';
import { register } from 'boardgame-server/src/sync/runtime';
import { recordTimeline } from 'boardgame-server/src/sync/timeline';
import type { RulesRequest, RulesSetup } from '@svg-table/table/rules';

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
	const engine = createEngine(game);
	let state = engine.initialize(numPlayers, preview?.setupData);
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
		const available = engine.inspect(state, seat);
		actions = available.actions;
		const choices = available.moves.map(({ name, label, inputs, enumerated }) => ({
			name,
			label,
			inputs,
			options: enumerated
				? actions.flatMap((action, id) =>
						action.move === name ? [{ id, label: action.args.map(describe).join(' · ') }] : []
					)
				: null
		}));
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
		const next = action && engine.move(state, seat, action);
		if (next) state = next;
		update(!next);
	};
	update();
}

function runTable(game: TableGame<TableGameState>, setup: RulesSetup, count: number) {
	const room = new BoardGameRoomState();
	room.minPlayers = game.minPlayers ?? count;
	room.maxPlayers = game.maxPlayers ?? count;
	const encoder = new Encoder(room);
	for (let i = 0; i < count; i++)
		room.players.set(String(i), new Player(String(i), `Player ${i + 1}`));
	const rules = register(createRuntime(game))(setup, count, room);
	const timeline = recordTimeline(encoder, rules.views);
	const active = () => [...room.seats.values()].filter((s) => s.active).map((s) => s.seat);
	let seat = active()[0] ?? '0';

	self.onmessage = ({ data }: MessageEvent<RulesRequest | { seat: string; cursor?: number }>) => {
		if ('seat' in data) {
			if (!rules.views.has(data.seat)) throw new Error('Unknown player.');
			seat = data.seat;
			const batch =
				data.cursor === undefined
					? { restore: [timeline.live(seat)], frames: [] }
					: timeline.since(seat, data.cursor);
			postMessage({ seat, active: active(), ...batch });
			return;
		}
		const { revision, id } = data;
		if (!rules.submit(seat, data, seat))
			return postMessage({ rejected: { revision, id, code: 'expired' } });
		timeline.record();
		const frame = timeline.latest(seat);
		postMessage({
			seat,
			active: active(),
			restore: [],
			frames: [frame],
			accepted: { revision, id, committedRevision: frame.revision }
		});
	};
	postMessage({ seat, active: active(), restore: [timeline.latest(seat)], frames: [] });
}
