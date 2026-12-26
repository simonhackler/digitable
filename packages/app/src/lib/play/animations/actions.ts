import type { BoardGameRoomState } from 'boardgame-server/src/sync/schema/MyRoomState';

type TableObject = {
	faceUp: boolean;
	rotation: number;
	parentId: string;
	contents?: string[];
};

// Colyseus mutates the schema in place. Copy only the values needed to
// distinguish discrete actions; continuous x/y updates use ClientPosition.
export function snapshot(state: BoardGameRoomState, sessionId: string) {
	const hands = new Map<string, string>();
	const stacks = new Map<string, string>();
	const table = new Map<string, TableObject>();
	for (const [playerId, player] of state.players) {
		for (const id of player.hand.keys()) hands.set(id, playerId);
	}
	const seat = state.seats?.values().next().value;
	if (seat) for (const id of seat.hand) hands.set(id, sessionId);
	for (const [id, component] of state.components) {
		const position = state.positions.get(id);
		if (!position?.visible) continue;
		const stack = component.type === 'stack' ? state.stacks.get(id) : undefined;
		const contents = stack ? [...stack.componentIds] : undefined;
		if (contents) for (const cardId of contents) stacks.set(cardId, id);
		table.set(id, {
			faceUp:
				seat && component.type === 'card'
					? !!state.faces?.has(id)
					: (state.flippable.get(id)?.isFaceUp ?? true),
			rotation: position.rotation,
			parentId: position.parentId,
			contents
		});
	}
	return { hands, stacks, table };
}

type Snapshot = ReturnType<typeof snapshot>;
type Action =
	| { type: 'draw'; objectId: string; sourceId: string; playerId: string; faceUp: boolean }
	| { type: 'play'; objectId: string; playerId: string }
	| { type: 'stack'; objectId: string; stackId: string; playerId?: string }
	| { type: 'flip' | 'rotate' | 'shuffle' | 'place'; objectId: string; before: TableObject };

export function detectActions(previous: Snapshot, next: Snapshot) {
	const actions: Action[] = [];
	for (const [objectId, playerId] of next.hands) {
		if (previous.hands.has(objectId)) continue;
		const sourceId = previous.stacks.get(objectId) ?? objectId;
		const source = previous.table.get(sourceId);
		if (source) actions.push({ type: 'draw', objectId, sourceId, playerId, faceUp: source.faceUp });
	}
	for (const [objectId, current] of next.table) {
		const playerId = previous.hands.get(objectId);
		if (playerId) {
			actions.push({ type: 'play', objectId, playerId });
			continue;
		}
		const before = previous.table.get(objectId);
		// In particular, the last card of a dissolved stack is not a play.
		if (!before) continue;
		if (current.faceUp !== before.faceUp) {
			actions.push({ type: 'flip', objectId, before });
		} else if (current.parentId !== before.parentId) {
			actions.push({ type: 'place', objectId, before });
		} else if (current.rotation !== before.rotation) {
			actions.push({ type: 'rotate', objectId, before });
		} else if (
			current.contents &&
			current.contents.length === before.contents?.length &&
			current.contents.some((id, i) => id !== before.contents?.[i]) &&
			current.contents.every((id) => previous.stacks.get(id) === objectId)
		) {
			actions.push({ type: 'shuffle', objectId, before });
		}
	}
	for (const [objectId, stackId] of next.stacks) {
		if (previous.stacks.has(objectId)) continue;
		const playerId = previous.hands.get(objectId);
		if (!playerId && !previous.table.has(objectId)) continue;
		// A new stack replaces the target card in place. Only the added
		// top card travelled there.
		const stack = next.table.get(stackId);
		if (!previous.table.has(stackId) && stack?.contents?.at(stack.faceUp ? 0 : -1) !== objectId)
			continue;
		actions.push({ type: 'stack', objectId, stackId, playerId });
	}
	return actions;
}
