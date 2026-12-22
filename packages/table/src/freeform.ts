import {
	children,
	parents,
	play,
	slotAccepts,
	transfer,
	type TableNode,
	type TableState
} from './index';
import { normalizeTableRotation } from './setup-geometry';

export type FreeformCommand =
	| 'draw'
	| 'stack'
	| 'flip'
	| 'rotate'
	| 'play'
	| 'move'
	| 'moveend'
	| 'shuffle';
type Payload = Record<string, unknown> & { sessionId: string };

export function isFiniteCoordinate(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function accepts(target: TableNode, node: TableNode) {
	if (!target?.container || target.hand || target.stack || target.card) return false;
	return !target.slot || slotAccepts(target.slot, node.deckName, node.card ? node.id : undefined);
}

function draw(table: TableState, node: TableNode, parent: TableNode, sessionId: string) {
	const ids = node.stack ? children(table, node.id) : [node.id];
	if (!ids.length) return false;
	const card = table.nodes[ids[node.faceUp ? 0 : ids.length - 1]];
	if (!card?.card) return false;
	let hand = Object.values(table.nodes).find((item) => item.hand?.owner === sessionId);
	if (!hand) {
		let id = `hand:${sessionId}`;
		while (Object.hasOwn(table.nodes, id)) id += ':';
		hand = { id, x: 0, y: 0, hand: { owner: sessionId }, container: { children: [] } };
		table.nodes[id] = hand;
		children(table, table.rootId).push(id);
	}
	if (!transfer(table, card.id, node.stack ? node.id : parent.id, hand.id)) return false;
	card.rotation = 0;
	card.faceUp = true;
	card.owner = sessionId;
	card.visible = false;

	if (node.stack && !node.stack.persistent && ids.length <= 1) {
		// Replace the pile in place, including in a capacity-one cell.
		const siblings = children(table, parent.id);
		siblings.splice(siblings.indexOf(node.id), 1, ...ids);
		delete table.nodes[node.id];
		const remaining = table.nodes[ids[0]];
		if (remaining) {
			remaining.x = node.x;
			remaining.y = node.y;
			remaining.rotation = node.rotation;
			remaining.faceUp = node.faceUp;
			remaining.visible = true;
		}
	}
	return true;
}

function stack(
	table: TableState,
	items: TableNode[],
	parent: Map<string, string>,
	createStackId: () => string
) {
	const [target, ...sources] = items;
	const added = sources.flatMap((item) => (item.stack ? children(table, item.id) : [item.id]));
	const id = target.stack ? target.id : createStackId();
	if (!target.stack) {
		const siblings = children(table, parent.get(target.id)!);
		siblings[siblings.indexOf(target.id)] = id;
		table.nodes[id] = {
			id,
			x: target.x,
			y: target.y,
			rotation: target.rotation,
			faceUp: target.faceUp,
			deckName: target.deckName,
			stack: { persistent: false },
			container: { children: [target.id] }
		};
		target.owner = '';
		target.visible = false;
	}
	for (const source of sources) {
		if (source.stack?.persistent) {
			children(table, source.id).length = 0;
			source.owner = '';
			continue;
		}
		const siblings = children(table, parent.get(source.id)!);
		siblings.splice(siblings.indexOf(source.id), 1);
		if (source.stack) delete table.nodes[source.id];
	}
	for (const cardId of added) {
		table.nodes[cardId].owner = '';
		table.nodes[cardId].visible = false;
	}
	const ids = children(table, id);
	if (target.faceUp) ids.unshift(...added);
	else ids.push(...added);
}

// Command names come from the room registry, but payload fields are untrusted.
export function applyFreeform(
	table: TableState,
	command: FreeformCommand,
	payload: Payload,
	createStackId: () => string
): boolean {
	const { sessionId, x, y, rotation, targetNodeId, ids } = payload;
	const parent = parents(table);
	function component(id: unknown) {
		if (typeof id !== 'string' || !parent.has(id)) return;
		const node = table.nodes[id];
		const container = table.nodes[parent.get(id)!];
		if ((!node?.card && !node?.stack) || container.stack) return;
		if (container.hand && container.hand.owner !== sessionId) return;
		if (command !== 'shuffle' && node.owner && node.owner !== sessionId) return;
		return node;
	}

	if (command === 'stack') {
		if (!Array.isArray(ids) || ids.length < 2 || new Set(ids).size !== ids.length) return false;
		if (!isFiniteCoordinate(x) || !isFiniteCoordinate(y)) return false;
		const items: TableNode[] = [];
		for (const id of ids) {
			const item = component(id);
			if (!item || item.locked) return false;
			if (item.stack && !item.container?.children.length) {
				if (items.length || !item.stack.persistent || !item.container) return false;
			}
			if (!items.length && table.nodes[parent.get(id)!].hand) return false;
			items.push(item);
		}
		stack(table, items, parent, createStackId);
		return true;
	}

	const node = component(
		command === 'shuffle'
			? payload.stackId
			: command === 'flip' || command === 'move' || command === 'rotate'
				? payload.componentId
				: payload.cardId
	);
	if (!node) return false;
	const source = table.nodes[parent.get(node.id)!];
	if (command === 'flip') {
		if (typeof payload.isFaceUp !== 'boolean') return false;
		node.faceUp = payload.isFaceUp;
		return true;
	}
	if (command === 'shuffle') {
		if (!node.stack || !node.container || node.container.children.length < 2) return false;
		const cards = node.container.children;
		for (let i = cards.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[cards[i], cards[j]] = [cards[j], cards[i]];
		}
		return true;
	}
	if (node.locked || (command !== 'play' && (source.hand || node.visible === false))) return false;
	if (command === 'draw') return draw(table, node, source, sessionId);
	if (command === 'rotate') {
		if (!isFiniteCoordinate(rotation)) return false;
		const group = table.nodes[parent.get(source.id)!];
		if (source.slot && (source.slot.mode !== 'free' || (group?.slot && group.slot.mode !== 'free')))
			return false;
		node.rotation = normalizeTableRotation(rotation);
		return true;
	}

	if (!isFiniteCoordinate(x) || !isFiniteCoordinate(y)) return false;
	if (rotation !== undefined && !isFiniteCoordinate(rotation)) return false;
	if (targetNodeId !== undefined && typeof targetNodeId !== 'string') return false;
	if (command === 'moveend' && node.owner !== sessionId) return false;
	if (command !== 'move' || targetNodeId !== undefined) {
		const target = typeof targetNodeId === 'string' && targetNodeId ? targetNodeId : table.rootId;
		if (!accepts(table.nodes[target], node)) return false;
		if (command === 'play') {
			if (
				source.hand?.owner !== sessionId ||
				!play(table, source.id, { type: 'play', cardId: node.id, targetNodeId: target })
			)
				return false;
		} else if (source.id !== target && !transfer(table, node.id, source.id, target)) return false;
	}
	node.x = x;
	node.y = y;
	if (typeof rotation === 'number') node.rotation = normalizeTableRotation(rotation);
	node.owner = command === 'move' ? sessionId : '';
	return true;
}

export function releaseDragLocks(table: TableState, sessionId: string) {
	const parent = parents(table);
	for (const node of Object.values(table.nodes)) {
		if (node.owner === sessionId && !table.nodes[parent.get(node.id)!]?.hand) node.owner = '';
	}
}

export function replaceSession(table: TableState, previous: string, next: string) {
	for (const node of Object.values(table.nodes)) {
		if (node.owner === previous) node.owner = next;
		if (node.hand?.owner === previous) node.hand.owner = next;
	}
}

export function removePlayer(table: TableState, sessionId: string) {
	releaseDragLocks(table, sessionId);
	const parent = parents(table);
	for (const hand of Object.values(table.nodes)) {
		if (hand.hand?.owner !== sessionId) continue;
		const cards = children(table, hand.id);
		for (const id of cards) {
			const card = table.nodes[id];
			card.owner = '';
			card.visible = true;
			card.faceUp = false;
		}
		const siblings = children(table, parent.get(hand.id)!);
		siblings.splice(siblings.indexOf(hand.id), 1);
		children(table, table.rootId).push(...cards);
		delete table.nodes[hand.id];
	}
}
