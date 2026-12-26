import type { BoardGameItemNew } from '$lib/pixi/item';
import type { RulesView } from '@svg-table/table/rules';
import type { HandContainer } from '../HandContainer';
import type { TableConnection } from '../room-types';
import { detectActions, snapshot } from './actions';
import type { createCardAnimations } from './card-animations';
import type { VisualPose } from './visual-pose';

type Options = {
	items: Map<string, BoardGameItemNew>;
	hand: HandContainer;
	animations: ReturnType<typeof createCardAnimations>;
	marker: (playerId: string) => VisualPose | undefined;
	refreshPlayers: () => void;
	beforeDraw: (item: BoardGameItemNew) => void;
	refreshStrokes: () => void;
};

export function connectRoomAnimations(room: TableConnection, options: Options, rules = false) {
	const { items, hand, animations, marker } = options;
	const origins = new Map<string, VisualPose>();
	let previous: ReturnType<typeof snapshot> | undefined;

	// Schema callbacks move/reparent items and may destroy an exhausted stack
	// before onStateChange fires. Retain the rendered source for this patch.
	function remember(item: BoardGameItemNew) {
		if (!item.visible || origins.has(item.id)) return;
		const pose = animations.pose(item);
		if (pose) origins.set(item.id, pose);
	}

	function update() {
		options.refreshPlayers();
		const next = snapshot(room.state, room.sessionId);
		const actions = previous ? detectActions(previous, next) : [];
		// New public cards without a trackable origin (e.g. a rolled die)
		// enter in place. Never invent a link to a concealed card.
		if (previous && rules) {
			for (const [id, current] of next.table) {
				if (current.contents || previous.table.has(id) || previous.hands.has(id)) continue;
				const item = items.get(id);
				const pose = item && animations.pose(item);
				if (item && pose)
					animations.animate(item, {
						from: { ...pose, y: pose.y - 30, width: pose.width * 0.6, height: pose.height * 0.6 },
						previousFace: false,
						duration: 230
					});
			}
		}
		const restoreHand = !previous || rules;
		if (!previous) {
			// Joining or reconnecting: restore the hand without playing old actions.
			for (const item of hand.boardGameItems) {
				if (next.hands.get(item.id) !== room.sessionId) hand.removeItem(item);
			}
		}
		previous = next;
		for (const action of actions) {
			const item = items.get(action.objectId);
			if (!item) continue;
			if (action.type === 'draw') {
				const source = items.get(action.sourceId);
				const from = origins.get(action.sourceId) ?? (source && animations.pose(source));
				if (action.playerId === room.sessionId) {
					options.beforeDraw(item);
					animations.reflow(hand.boardGameItems, () => hand.addItem(item));
					if (from)
						animations.animate(item, {
							from,
							duration: 280,
							previousFace: action.faceUp,
							faceUp: true,
							arc: 18
						});
					options.refreshStrokes();
				} else if (from && marker(action.playerId)) {
					animations.animate(item, {
						from,
						to: () => marker(action.playerId),
						duration: 280,
						faceUp: false,
						arc: 18
					});
				}
				continue;
			}
			if (action.type === 'play') {
				// Only freeform predicts a local play before the server commits it.
				const local = action.playerId === room.sessionId;
				if (local && !rules) continue;
				const from = local ? origins.get(item.id) : marker(action.playerId);
				if (from)
					animations.animate(item, {
						from,
						duration: !local && rules ? 420 : 200,
						previousFace: local,
						arc: !local && rules ? 34 : 14
					});
				continue;
			}
			if (action.type === 'stack') {
				const target = items.get(action.stackId);
				const from =
					action.playerId && action.playerId !== room.sessionId
						? marker(action.playerId)
						: (origins.get(item.id) ?? animations.pose(item));
				if (target && from)
					animations.animate(item, {
						from,
						to: () => animations.pose(target),
						faceUp: next.table.get(target.id)?.faceUp,
						duration: 160,
						lift: 5
					});
				continue;
			}
			const from = origins.get(item.id) ?? animations.pose(item);
			if (!from) continue;
			if (action.type === 'flip') {
				const before = action.before;
				animations.animate(item, {
					from,
					previousFace: before.faceUp,
					previousCard: before.contents?.at(before.faceUp ? 0 : -1),
					duration: 200,
					arc: 5
				});
			}
			if (action.type === 'shuffle')
				animations.animate(item, { from, duration: 400, shuffle: true });
			if (action.type === 'rotate') animations.animate(item, { from, duration: 140 });
			if (action.type === 'place' && origins.has(item.id))
				animations.animate(item, { from, duration: 150 });
		}
		// Restore hands on join/reconnect and when a private card becomes
		// authorized without a previously visible source to animate from.
		if (restoreHand) {
			for (const [id, player] of next.hands) {
				const item = items.get(id);
				if (player === room.sessionId && item && !hand.hasItem(item)) {
					options.beforeDraw(item);
					hand.addItem(item);
				}
			}
			options.refreshStrokes();
		}
		origins.clear();
	}

	function reset() {
		previous = undefined;
		origins.clear();
		animations.clear();
	}

	if (!rules && room.state.components?.size) update();
	const unsubscribe = rules ? undefined : room.subscribe(update, reset);
	return {
		reset,
		update(play?: RulesView['play'], draw?: { from: string; card: string; player: string }) {
			// A rules snapshot omits other hands. Restore only the origin of
			// the single card that just became public, never the hand itself.
			if (play && previous && !previous.table.has(play.cardId))
				previous.hands.set(play.cardId, play.playerId);
			if (previous && draw) {
				if (draw.card) previous.stacks.set(draw.card, draw.from);
				else {
					const pile = items.get(draw.from);
					const target = marker(draw.player);
					if (pile && target) animations.depart(pile, target);
				}
			}
			update();
		},
		remember,
		// Record already presented changes so their acknowledgement is a no-op.
		predict(item: BoardGameItemNew) {
			const entry = previous?.table.get(item.id);
			if (!entry) return;
			entry.rotation = item.clientPosition?.clientPositionState.rotation ?? entry.rotation;
			entry.parentId = item.clientPosition?.clientPositionState.parentId ?? entry.parentId;
			entry.faceUp = item.clientFlippable?.clientFlippableState.isFaceUp ?? entry.faceUp;
		},
		destroy() {
			unsubscribe?.();
			animations.destroy();
		}
	};
}
