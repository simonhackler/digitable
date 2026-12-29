import { StateView } from '@colyseus/schema';
import type { LegalAction } from 'boardgame.io';
import type { Execution, RulesRuntime, TableGameState } from '@digitable/rules-runtime';
import type { PlayAction } from '@svg-table/table';
import type { RulesChoice, RulesSetup } from '@svg-table/table/rules';
import { opaqueId, presentation } from './presentation';
import { syncList } from './project-table';
import { type BoardGameRoomState, Seat } from './schema/MyRoomState';

export default { register };

function isPlay(value: unknown): value is PlayAction {
	return (
		typeof value === 'object' &&
		value !== null &&
		'type' in value &&
		value.type === 'play' &&
		'cardId' in value &&
		typeof value.cardId === 'string' &&
		'targetNodeId' in value &&
		typeof value.targetNodeId === 'string'
	);
}

export function register<G extends TableGameState>(runtime: RulesRuntime<G>) {
	return (setup: RulesSetup, numPlayers: number, room: BoardGameRoomState) => {
		const initial = runtime.initialize({ table: setup.table, numPlayers, seed: opaqueId() });
		let checkpoint = initial.checkpoint;
		const project = presentation(setup, room);
		const views = new Map<string, StateView>();
		const offers = new Map<string, Map<string, LegalAction>>();
		for (const seat of Object.keys(initial.seats)) {
			const record = new Seat();
			record.seat = seat;
			room.seats.set(seat, record);
			const view = new StateView();
			view.add(record);
			views.set(seat, view);
		}

		function synchronize(
			{ checkpoint: { state }, seats }: Execution<G>,
			move?: {
				actor: string;
				session: string;
				play?: string;
				draw?: { from: string; card: string };
			}
		) {
			const { G, ctx } = state;
			const { cards, hands } = project(G.table);
			for (const [seat, view] of views) {
				const record = room.seats.get(seat)!;
				const { policy, actions } = seats[seat];
				const reveal = new Set(policy.faceUp);
				const hidden = new Set(policy.hidden);
				const known = new Map<string, string>();
				const exposed = new Set<string>();
				const restricted = new Set<string>();
				for (const [id, { alias, hand }] of cards) {
					if (hand !== undefined && hand !== seat) {
						restricted.add(alias);
						continue;
					}
					known.set(id, alias);
					if (!hidden.has(id) && (hand === seat || reveal.has(id) || G.table.nodes[id].faceUp))
						exposed.add(alias);
				}
				const backs = new Set<string>();
				for (const [id, component] of room.components) {
					if (!restricted.has(id) && component.backId) backs.add(component.backId);
				}
				for (const map of [
					room.components,
					room.positions,
					room.flippable,
					room.faces,
					room.backs
				]) {
					for (const [id, item] of map) {
						const allowed =
							map === room.faces
								? exposed.has(id)
								: map === room.backs
									? backs.has(id)
									: !restricted.has(id);
						if (allowed && !view.has(item)) view.add(item);
						if (!allowed && view.has(item)) view.remove(item);
					}
				}

				const offered = new Map<string, LegalAction>();
				offers.set(seat, offered);
				const choices = actions.map(({ move, args, label }): RulesChoice => {
					const id = opaqueId();
					offered.set(id, { move, args });
					if (!args.length) return { id, type: 'button', label: label || move };
					const option = args[0];
					if (
						args.length === 1 &&
						option &&
						typeof option === 'object' &&
						'type' in option &&
						option.type === 'select' &&
						'label' in option &&
						typeof option.label === 'string' &&
						'cardIds' in option &&
						Array.isArray(option.cardIds)
					) {
						const cardIds = option.cardIds.map((key: string) => {
							const card = known.get(key);
							if (!card) throw new Error(`Unknown selection for ${move}`);
							return card;
						});
						return {
							id,
							type: 'button',
							label: label ? `${label} · ${option.label}` : option.label,
							cardIds
						};
					}
					if (args.length === 1 && isPlay(option)) {
						const cardId = known.get(option.cardId);
						const targetNodeId = option.targetNodeId;
						if (cardId && room.positions.has(targetNodeId) && !restricted.has(targetNodeId))
							return { id, type: 'play', cardId, targetNodeId };
					}
					throw new Error(`Unsupported legal action: ${move}`);
				});
				const played = move?.play && move.actor !== seat && known.get(move.play);
				record.playedCard = played && room.positions.get(played)?.visible ? played : '';
				record.playedBy = record.playedCard && move ? move.session : '';
				// Observers see a back leave a public pile, never its new hand alias.
				record.drawnFrom = move?.draw?.from ?? '';
				record.drawnBy = move?.draw ? move.session : '';
				record.drawnCard =
					move?.draw && move.actor === seat ? (known.get(move.draw.card) ?? '') : '';
				record.status = policy.status;
				record.phase = ctx.phase ?? '';
				record.stage = ctx.activePlayers?.[seat] ?? '';
				record.active = ctx.activePlayers
					? Object.hasOwn(ctx.activePlayers, seat)
					: ctx.currentPlayer === seat;
				record.turn = ctx.turn;
				record.finished = ctx.gameover !== undefined;
				record.revision = state._stateID;
				record.choices = JSON.stringify(choices);
				syncList(record.hand, [...(hands.get(seat) ?? [])]);
			}
		}

		function submit(seat: string, request: unknown, session: string) {
			if (
				!request ||
				typeof request !== 'object' ||
				!('revision' in request) ||
				request.revision !== checkpoint.state._stateID ||
				!('id' in request) ||
				typeof request.id !== 'string' ||
				Object.keys(request).length !== 2
			)
				return false;
			const action = offers.get(seat)?.get(request.id);
			if (!action) return false;
			const next = runtime.move(checkpoint, { seat, revision: request.revision, action });
			if (!next || next.checkpoint.state._stateID !== checkpoint.state._stateID + 1) return false;
			const [option] = action.args;
			// A concealed pile has anonymous slots. Recognize a single draw
			// before projection loses the link between the two representations.
			const table = next.checkpoint.state.G.table;
			const draw = [...room.stacks.keys()].flatMap((from) => {
				if (!room.positions.get(from)?.visible) return [];
				const before = checkpoint.state.G.table.nodes[from]?.container?.children ?? [];
				const after = table.nodes[from]?.container?.children ?? [];
				if (before.length !== after.length + 1) return [];
				const card = Object.values(table.nodes)
					.filter((node) => node.hand?.owner === seat)
					.flatMap((node) => node.container?.children ?? [])
					.find((id) => before.includes(id));
				return card ? [{ from, card }] : [];
			});
			synchronize(next, {
				actor: seat,
				session,
				play: isPlay(option) ? option.cardId : undefined,
				draw: draw.length === 1 ? draw[0] : undefined
			});
			checkpoint = next.checkpoint;
			return true;
		}
		synchronize(initial);
		return { views, submit };
	};
}
