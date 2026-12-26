import { parents, type TableState } from '@svg-table/table';
import type { ArraySchema, MapSchema, StateView } from '@colyseus/schema';
import {
	type BoardGameRoomState,
	Component,
	Flippable,
	Layout,
	LayoutNode,
	Stack
} from './schema/MyRoomState';

function update<T extends object>(target: T, fields: Partial<T>) {
	for (const key in fields) {
		if (target[key] !== fields[key]) target[key] = fields[key]!;
	}
}

export function syncList(target: ArraySchema<string>, ids: string[] = []) {
	while (target.length > ids.length) target.pop();
	for (let i = 0; i < ids.length; i++) {
		if (i >= target.length) target.push(ids[i]);
		else if (target[i] !== ids[i]) target[i] = ids[i];
	}
}

export function prune<T>(map: MapSchema<T>, keep: Set<string>) {
	for (const id of map.keys()) {
		if (!keep.has(id)) map.delete(id);
	}
}

// Keep schema references stable: both the renderer and Colyseus listen to
// individual instances, including the lists inside stacks and layouts.
export function projectTable(table: TableState, state: BoardGameRoomState, freeform?: StateView) {
	const parent = parents(table);
	const positions = new Set<string>();
	const components = new Set<string>();
	const stacks = new Set<string>();
	const hands = new Map<string, Set<string>>();
	// Authored roots are initialized with dimensions (including zero); the
	// synthetic container for legacy payloads has no layout dimensions.
	const root = table.nodes[table.rootId];
	const syntheticRoot = root.locked && root.width === undefined && root.height === undefined;

	for (const node of Object.values(table.nodes)) {
		const { id, container, slot } = node;
		if (node.hand) {
			const cards = hands.get(node.hand.owner) ?? new Set<string>();
			for (const card of container?.children ?? []) cards.add(card);
			hands.set(node.hand.owner, cards);
			continue;
		}
		if (id === table.rootId && syntheticRoot) continue;
		if (node.stack && !container?.children.length) continue;
		const source = table.nodes[parent.get(id)!];
		const hidden = !!(source?.hand || source?.stack);
		const component = !!(node.card || node.stack);
		const kind = node.stack
			? 'stack'
			: node.card
				? 'component'
				: id === table.rootId
					? 'table'
					: slot?.mode === 'grid' || slot?.mode === 'horizontal-flex'
						? 'group'
						: 'slot';
		const position = state.positions.get(id) ?? new LayoutNode(id);
		update(position, {
			kind,
			componentId: component ? id : '',
			parentId: hidden || (syntheticRoot && source?.id === table.rootId) ? '' : (source?.id ?? ''),
			x: node.x,
			y: node.y,
			width: node.width ?? 0,
			height: node.height ?? 0,
			rotation: node.rotation ?? 0,
			visible: !hidden && node.visible !== false,
			locked: node.locked ?? false
		});
		if (container && !component) {
			const layout = position.layout ?? new Layout();
			update(layout, { mode: slot?.mode ?? 'free', maxChildren: container.capacity ?? 0 });
			syncList(layout.acceptedDeckNames, slot?.acceptedDeckNames);
			syncList(layout.acceptedCardIds, slot?.acceptedCardIds);
			if (!position.layout) position.layout = layout;
		} else if (position.layout) position.layout = undefined;
		if (!state.positions.has(id)) state.positions.set(id, position);
		positions.add(id);

		if (!component) continue;
		components.add(id);
		const owner = source?.hand?.owner ?? node.owner ?? '';
		const type = node.stack ? 'stack' : 'card';
		const componentName = node.deckName ?? '';
		const existing = state.components.get(id);
		if (existing) update(existing, { owner, type, componentName });
		else state.components.set(id, new Component(id, owner, type, componentName));
		const flip = state.flippable.get(id);
		if (flip) update(flip, { isFaceUp: node.faceUp ?? false });
		else state.flippable.set(id, new Flippable(node.faceUp ?? false));

		if (node.stack && container) {
			stacks.add(id);
			const stack = state.stacks.get(id);
			if (stack) syncList(stack.componentIds, container.children);
			else state.stacks.set(id, new Stack(container.children));
		}
	}

	prune(state.positions, positions);
	prune(state.components, components);
	prune(state.flippable, components);
	prune(state.stacks, stacks);
	if (!freeform) return hands;
	for (const map of [state.components, state.positions, state.flippable]) {
		for (const item of map.values()) if (!freeform.has(item)) freeform.add(item);
	}
	for (const [session, player] of state.players) {
		const cards = hands.get(session) ?? new Set<string>();
		prune(player.hand, cards);
		for (const id of cards) {
			if (!player.hand.has(id)) player.hand.set(id, true);
		}
	}
	return hands;
}
