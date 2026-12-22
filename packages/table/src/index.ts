export type TableState = {
	rootId: string;
	nodes: Record<string, TableNode>;
	bindings?: Record<string, string>;
};
type SlotFilter = { acceptedDeckNames?: string[]; acceptedCardIds?: string[] };

// A node can have several capabilities. Membership lives only in the ordered
// child lists; parent references in a renderer are derived from those lists.
export type TableNode = {
	id: string;
	x: number;
	y: number;
	width?: number;
	height?: number;
	rotation?: number;
	locked?: boolean;
	visible?: boolean;
	faceUp?: boolean;
	owner?: string;
	deckName?: string;
	card?: { definitionId?: string; fields?: Record<string, string> };
	container?: { children: string[]; capacity?: number };
	stack?: { persistent: boolean };
	hand?: { owner: string };
	slot?: SlotFilter & { mode: 'grid' | 'horizontal-flex' | 'free' };
};

export type PlayAction = { type: 'play'; cardId: string; targetNodeId: string };
// The server offers complete selections. Only the label and seat-local aliases
// reach the player, who submits the opaque offer rather than supplying card IDs.
export type SelectAction = { type: 'select'; label: string; cardIds: string[] };

export function slotAccepts(slot: SlotFilter, deckName: string | undefined, cardId?: string) {
	const { acceptedDeckNames: decks = [], acceptedCardIds: cards = [] } = slot;
	if (!decks.length && !cards.length) return true;
	if (deckName && decks.includes(deckName)) return true;
	return (
		!!cardId && (cards.includes(cardId) || (!!deckName && cards.includes(`${deckName}:${cardId}`)))
	);
}

export function parents(table: TableState) {
	const result = new Map<string, string>();
	for (const node of Object.values(table.nodes)) {
		for (const id of node.container?.children ?? []) result.set(id, node.id);
	}
	return result;
}

export function children(table: TableState, id: string) {
	const container = table.nodes[id]?.container;
	if (!container) throw new Error(`Not a container: ${id}`);
	return container.children;
}

export function transfer(table: TableState, id: string, from: string, to: string) {
	const source = table.nodes[from]?.container;
	const target = table.nodes[to]?.container;
	if (!source || !target || from === to || !table.nodes[id]) return false;
	const index = source.children.indexOf(id);
	if (index < 0 || (target.capacity && target.children.length >= target.capacity)) return false;
	if (table.nodes[id].container) {
		const parent = parents(table);
		for (let cursor: string | undefined = to; cursor; cursor = parent.get(cursor)) {
			if (cursor === id) return false;
		}
	}
	source.children.splice(index, 1);
	target.children.push(id);
	return true;
}

export function play(table: TableState, from: string, action: PlayAction) {
	const { cardId, targetNodeId } = action;
	if (!table.nodes[cardId]?.card || !transfer(table, cardId, from, targetNodeId)) return false;
	const card = table.nodes[cardId];
	card.visible = true;
	card.owner = '';
	return true;
}
