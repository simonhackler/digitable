import type { TableState, TableNode } from './index';
import { bindSetup } from './bindings';
import type {
	InitGamePayload,
	InitLayoutNodePayload,
	InitTableItemPayload,
	Table,
	TableSlot,
	TableSlotContent,
	TablePlacement
} from './setup-types';
export type * from './setup-types';
export * from './bindings';
export * from './setup-geometry';
import {
	positiveSize,
	normalizeTableRotation,
	canonicalPositionFromTablePose,
	tableSlotCellCount,
	tableSlotCellPose,
	tableSlotCellRect,
	tableSlotTargetId,
	type TableItemSize
} from './setup-geometry';

export const TABLE_NODE_ID = 'table';

type CardDefinition = TableItemSize & { id: string; fields?: Record<string, string> };
export type LoadedDeck<Card extends CardDefinition = CardDefinition> = {
	deckName: string;
	cards: Card[];
};

export type TablePlayItem = {
	id: string;
	variable?: string;
	type: 'card' | 'stack';
	componentIds: string[];
	empty?: boolean;
	x: number;
	y: number;
	width: number;
	height: number;
	rotation: number;
	deckName?: string;
	parentId?: string;
	cardSizes?: CardDefinition[];
};

export type TablePlayPlan = {
	table: Table;
	items: TablePlayItem[];
};

export function tableReferencedDeckNames(table: Table): Set<string> {
	const deckNames = new Set<string>();

	for (const placement of table.placements) {
		deckNames.add(placement.deckName);
	}
	for (const slot of table.slots) {
		for (const content of slot.contents ?? []) {
			deckNames.add(content.deckName);
		}
	}

	return deckNames;
}

function runtimeCardId(deckName: string, tableCardId: string): string {
	const prefix = `${deckName}:`;
	return tableCardId.startsWith(prefix) ? tableCardId.slice(prefix.length) : tableCardId;
}

function shuffledCardIds(cardIds: string[], shuffle: boolean | undefined): string[] {
	if (!shuffle) return cardIds;
	const ids = [...cardIds];
	for (let i = ids.length - 1; i > 0; i -= 1) {
		const j = Math.floor(Math.random() * (i + 1));
		const temp = ids[i];
		ids[i] = ids[j];
		ids[j] = temp;
	}
	return ids;
}

function slotLayoutNodes(slot: TableSlot): InitLayoutNodePayload[] {
	const cellCount = tableSlotCellCount(slot);
	const groupNode: InitLayoutNodePayload = {
		id: slot.id,
		kind: cellCount > 0 ? 'group' : 'slot',
		parentId: TABLE_NODE_ID,
		x: slot.x,
		y: slot.y,
		width: slot.width,
		height: slot.height,
		rotation: slot.rotation ?? 0,
		visible: true,
		locked: true,
		layout: {
			mode: slot.layout?.mode ?? 'free',
			maxChildren: cellCount,
			acceptedDeckNames: slot.acceptedDeckNames,
			acceptedCardIds: slot.acceptedCardIds
		}
	};

	const cellNodes = Array.from({ length: cellCount }, (_unused, index) => {
		const rect = tableSlotCellRect(slot, index);
		return {
			id: tableSlotTargetId(slot, index),
			kind: 'slot' as const,
			parentId: slot.id,
			...rect,
			visible: true,
			locked: true,
			layout: {
				mode: 'free' as const,
				maxChildren: 1,
				acceptedDeckNames: slot.acceptedDeckNames,
				acceptedCardIds: slot.acceptedCardIds
			}
		};
	});

	return [groupNode, ...cellNodes];
}

export function buildTablePlayPlan(
	table: Table,
	loadedDecks: LoadedDeck[],
	warn: (message: string) => void = (message) => console.warn(message)
): TablePlayPlan {
	const decks = new Map(
		loadedDecks.map((deck) => [deck.deckName, new Map(deck.cards.map((card) => [card.id, card]))])
	);
	const used = new Set<string>();
	function resolve(
		input: TablePlacement | { slot: TableSlot; content: TableSlotContent; index: number }
	): TablePlayItem[] {
		const cell = 'slot' in input ? input : undefined;
		const source = 'slot' in input ? input.content : input;
		const { deckName } = source;
		const cards = decks.get(deckName);
		const context = 'slot' in input ? `slot "${input.slot.label}"` : `placement "${input.label}"`;
		const empty = !('slot' in input) && input.type === 'deck' && input.empty === true;
		if (empty && input.cardIds.length) warn(`Ignoring card IDs in empty ${context}.`);
		if (empty && !cards?.size) {
			warn(`Cannot size empty ${context} without cards in deck "${deckName}".`);
			return [];
		}
		// An unmarked empty card list still selects the remainder of the deck.
		let requested: Iterable<string> = [];
		if (source.type === 'card') requested = [source.cardId];
		else if (!empty) {
			requested =
				'cardIds' in source && source.cardIds.length ? source.cardIds : (cards?.keys() ?? []);
		}
		const ids = new Set<string>();
		for (const ref of requested) {
			const id = cards?.has(ref) ? ref : runtimeCardId(deckName, ref);
			if (!cards?.has(id)) {
				warn(`Skipping unknown table card "${ref}" in ${context}.`);
				continue;
			}
			if (used.has(id) || ids.has(id)) {
				// Placed decks contain the remainder after individual cards and slots are reserved.
				if (source.type === 'deck' && !cell && used.has(id)) continue;
				warn(`Skipping duplicate table card "${ref}" in ${context}.`);
				continue;
			}
			ids.add(id);
		}
		for (const id of ids) used.add(id);
		const componentIds = shuffledCardIds([...ids], source.type === 'deck' && source.shuffle);
		const first =
			source.type === 'card' ? cards?.get(componentIds[0]) : cards?.values().next().value;
		if (!first || (!empty && !componentIds.length)) return [];
		const size = { width: positiveSize(first.width), height: positiveSize(first.height) };
		// Hidden cards inherit the stack dimensions unless a deck mixes card sizes.
		const cardSizes =
			source.type === 'card'
				? []
				: componentIds.flatMap((id) => {
						const card = cards?.get(id);
						if (!card || (card.width === size.width && card.height === size.height)) return [];
						return [{ id, width: positiveSize(card.width), height: positiveSize(card.height) }];
					});
		const cellIndex = cell ? (cell.content.cellIndex ?? cell.index) : 0;
		const pose =
			'slot' in input
				? tableSlotCellPose(input.slot, cellIndex)
				: { centerX: input.x, centerY: input.y, rotation: input.rotation };
		const id =
			source.type === 'card'
				? first.id
				: 'slot' in input
					? `${input.slot.id}:${input.index}:${deckName}`
					: input.id;
		return [
			{
				id,
				...('variable' in input && input.variable ? { variable: input.variable } : {}),
				type: source.type === 'card' ? 'card' : 'stack',
				componentIds,
				...(empty ? { empty: true } : {}),
				deckName,
				...size,
				...canonicalPositionFromTablePose(pose, size),
				rotation: cell ? (cell.slot.rotation ?? 0) : pose.rotation,
				...(cell ? { parentId: tableSlotTargetId(cell.slot, cellIndex) } : {}),
				...(cardSizes.length ? { cardSizes } : {})
			}
		];
	}
	const placed = table.placements.map((placement) =>
		placement.type === 'card' ? resolve(placement) : undefined
	);
	const contents = table.slots.flatMap((slot) =>
		(slot.contents ?? []).flatMap((content, index) => resolve({ content, slot, index }))
	);
	const items = table.placements.flatMap((placement, index) => placed[index] ?? resolve(placement));
	return { table, items: [...items, ...contents] };
}

export function buildTableInitPayload(plan: TablePlayPlan): InitGamePayload {
	return {
		layoutNodes: [
			{
				id: TABLE_NODE_ID,
				kind: 'table' as const,
				x: 0,
				y: 0,
				width: plan.table.table.width,
				height: plan.table.table.height,
				visible: true,
				locked: true,
				layout: {
					mode: 'free'
				}
			},
			...plan.table.slots.flatMap((slot) => slotLayoutNodes(slot)),
			...plan.items.map((item) => ({
				id: item.id,
				kind: item.type === 'stack' ? ('stack' as const) : ('component' as const),
				parentId: item.parentId ?? TABLE_NODE_ID,
				componentId: item.id,
				x: item.x,
				y: item.y,
				width: item.width,
				height: item.height,
				rotation: item.rotation,
				visible: true,
				locked: false
			})),
			...plan.items.flatMap((item) =>
				(item.cardSizes ?? []).map((size) => ({
					...size,
					kind: 'component' as const,
					parentId: item.id,
					x: item.x,
					y: item.y,
					visible: false
				}))
			)
		],
		tableItems: plan.items.map((item) => ({
			id: item.id,
			type: item.type,
			componentIds: item.componentIds,
			...(item.empty ? { empty: true } : {}),
			x: item.x,
			y: item.y,
			parentId: item.parentId ?? TABLE_NODE_ID,
			componentName: item.deckName ?? ''
		}))
	};
}

export function tableFromInit(payload: InitGamePayload, createStackId: () => string): TableState {
	if (payload.tableItems) return initializeTable(payload, 'freeform');
	// Legacy stacks used staggered hidden coordinates and face-down singletons.
	const tableItems = (payload.stacks ?? []).map(({ componentIds }): InitTableItemPayload => {
		const single = componentIds.length === 1;
		return {
			id: single ? componentIds[0] : createStackId(),
			type: single ? 'card' : 'stack',
			componentIds,
			x: 400,
			y: 400
		};
	});
	return initializeTable({ layoutNodes: payload.layoutNodes, tableItems }, 'legacy');
}

export function compileTable(table: Table, decks: LoadedDeck[]): TableState {
	const plan = buildTablePlayPlan(table, decks, (message) => {
		throw new Error(message);
	});
	// Authored slots, generated cells, stacks and cards occupy one ID space.
	const ids = new Set([TABLE_NODE_ID]);
	function reserve(id: string) {
		if (ids.has(id)) throw new Error(`Duplicate table ID: ${id}`);
		ids.add(id);
	}
	for (const slot of table.slots) {
		reserve(slot.id);
		for (let i = 0; i < tableSlotCellCount(slot); i++) reserve(tableSlotTargetId(slot, i));
	}
	for (const item of plan.items) {
		if (item.type === 'stack') reserve(item.id);
		for (const id of item.componentIds) reserve(id);
	}
	const state = initializeTable(buildTableInitPayload(plan), 'authored');
	for (const { cards } of decks) {
		for (const { id, fields } of cards) {
			const card = state.nodes[id]?.card;
			if (card && fields) card.fields = fields;
		}
	}
	return { ...state, bindings: bindSetup(table, plan.items) };
}

function initializeTable(
	payload: InitGamePayload,
	mode: 'authored' | 'freeform' | 'legacy'
): TableState {
	const layout = payload.layoutNodes ?? [];
	const items = payload.tableItems ?? [];
	const nodes: TableState['nodes'] = Object.create(null);
	const parents = new Map<string, string>();
	const root = layout.find((node) => node.kind === 'table');
	let rootId = root?.id ?? TABLE_NODE_ID;
	if (!root) {
		const ids = new Set([
			...layout.map((node) => node.id),
			...items.flatMap((item) => [item.id, ...item.componentIds])
		]);
		while (ids.has(rootId)) rootId += ':';
		nodes[rootId] = {
			id: rootId,
			x: 0,
			y: 0,
			locked: true,
			visible: true,
			container: { children: [] }
		};
	}

	for (const position of layout) {
		const {
			id,
			x,
			y,
			width = 0,
			height = 0,
			rotation = 0,
			visible = true,
			locked = false,
			kind,
			layout
		} = position;
		const node: TableNode = {
			id,
			x,
			y,
			width,
			height,
			rotation: normalizeTableRotation(rotation),
			visible,
			locked
		};
		if (kind !== 'component') {
			node.container = { children: [] };
			if (layout?.maxChildren) node.container.capacity = layout.maxChildren;
		}
		if (kind === 'slot' || (kind === 'group' && layout)) {
			const mode = layout?.mode;
			node.slot = {
				mode: mode === 'grid' || mode === 'horizontal-flex' ? mode : 'free',
				acceptedDeckNames: [...new Set(layout?.acceptedDeckNames)],
				acceptedCardIds: [...new Set(layout?.acceptedCardIds)]
			};
		}
		if (kind === 'hand') node.hand = { owner: position.componentId ?? '' };
		nodes[id] = node;
		parents.set(id, position.parentId || rootId);
	}

	const legacy = mode === 'legacy';
	for (const item of items) {
		const { id, x, y, componentIds, componentName: deckName = '' } = item;
		const single = item.type === 'card';
		const position = nodes[id];
		parents.set(id, item.parentId || parents.get(id) || rootId);
		if (!single) {
			nodes[id] = {
				...position,
				id,
				x,
				y,
				deckName,
				width: position?.width ?? 0,
				height: position?.height ?? 0,
				locked: position?.locked ?? false,
				rotation: position?.rotation ?? 0,
				visible: true,
				faceUp: false,
				owner: '',
				stack: { persistent: mode === 'authored' || item.empty === true },
				container: { children: [...componentIds] }
			};
		}
		for (const [index, cardId] of componentIds.entries()) {
			const card = nodes[cardId];
			if (!single) parents.delete(cardId);
			nodes[cardId] = {
				...card,
				id: cardId,
				card: { definitionId: cardId },
				deckName,
				width: card?.width || position?.width || 0,
				height: card?.height || position?.height || 0,
				x: legacy ? 10 + index * 220 : x,
				y: legacy ? 50 + index * 320 : y,
				rotation: card?.rotation ?? 0,
				locked: card?.locked ?? false,
				visible: single,
				faceUp: single && !legacy,
				owner: ''
			};
		}
	}
	// Resolve links after every node exists, preserving authored order even for numeric IDs.
	for (const [id, parentId] of parents) {
		if (id === rootId) continue;
		const parent = nodes[parentId]?.container ?? nodes[rootId].container;
		if (!parent) throw new Error(`Missing table container: ${rootId}`);
		parent.children.push(id);
	}
	return { rootId, nodes };
}
