import type { TableNode, TableState } from '@svg-table/table';
import type { RulesSetup } from '@svg-table/table/rules';
import { projectTable, prune } from './project-table';
import { Artwork, type BoardGameRoomState } from './schema/MyRoomState';

// Opaque-origin workers expose getRandomValues but not randomUUID.
export function opaqueId() {
	return Array.from(crypto.getRandomValues(new Uint32Array(4)), (word) =>
		word.toString(16).padStart(8, '0')
	).join('');
}

// Keep only associations present in the last projection. A card returning
// from a concealed pile must not regain either its old alias or schema ref.
type Associations = {
	cards: Map<string, { alias: string; hand?: string; definition?: string }>;
	covers: Map<string, string>;
	piles: Map<string, string[]>;
};

export function presentation(setup: RulesSetup, source: TableState, previous?: Associations) {
	const covers = new Map(previous?.covers);
	const piles = new Map<string, string[]>();
	const samples = new Map<string | undefined, string>();
	for (const node of Object.values(setup.table.nodes)) {
		if (!node.stack || !node.container?.children.length) continue;
		const definition = setup.table.nodes[node.container.children[0]].card?.definitionId;
		if (definition) samples.set(node.deckName, definition);
	}

	const table: TableState = { rootId: source.rootId, nodes: Object.create(null) };
	const cards: Associations['cards'] = new Map();
	const backs = new Map<string, string>();
	const faces = new Map<string, string>();
	const images = new Map<string, string>();

	function card(
		id: string,
		definition: string | undefined,
		placement: Partial<TableNode>,
		pile = false
	) {
		if (!definition || !setup.art[definition])
			throw new Error('Missing artwork for a card or pile. Check the table setup.');
		const art = setup.art[definition];
		const back = covers.get(art.back) ?? opaqueId();
		covers.set(art.back, back);
		backs.set(id, back);
		images.set(back, art.back);
		if (!pile) faces.set(id, art.front);
		table.nodes[id] = {
			x: 0,
			y: 0,
			...placement,
			id,
			card: {},
			width: art.width,
			height: art.height
		};
		return id;
	}

	// Traverse only reachable nodes. Never spread a logical card, slot
	// filter, authored field or deck name into the synchronized table.
	function visit(id: string, hand?: string): string {
		const node = source.nodes[id];
		const { x, y, width, height, faceUp, visible, rotation, locked } = node;
		const placement = { x, y, width, height, faceUp, visible, rotation, locked };
		if (node.card) {
			const prior = previous?.cards.get(id);
			const definition = node.card.definitionId;
			if (prior && prior.definition !== definition) throw new Error('Card definition changed');
			const alias = prior && (hand === undefined || hand === prior.hand) ? prior.alias : opaqueId();
			cards.set(id, { alias, hand, definition });
			return card(alias, node.card.definitionId, placement);
		}
		const target: TableNode = (table.nodes[id] = {
			...placement,
			id,
			hand: node.hand,
			stack: node.stack,
			slot: node.slot && { mode: node.slot.mode }
		});
		if (!node.container) return id;
		const { capacity, children } = node.container;
		if (!node.stack) {
			const owner = node.hand?.owner ?? hand;
			target.container = {
				capacity,
				children: children.flatMap((child) => {
					const entry = source.nodes[child];
					if (owner === undefined && entry.card && entry.visible === false) return [];
					return [visit(child, owner)];
				})
			};
			return id;
		}
		// Pile entries denote anonymous positions, never the shuffled cards.
		const slots = previous?.piles.get(id)?.slice() ?? [];
		slots.length = children.length;
		piles.set(id, slots);
		target.faceUp = false;
		target.container = {
			capacity,
			children: children.map((_, index) =>
				card((slots[index] ??= opaqueId()), samples.get(node.deckName), {}, true)
			)
		};
		return id;
	}
	visit(source.rootId);
	function apply(state: BoardGameRoomState) {
		const hands = projectTable(table, state);
		for (const [id, back] of backs) state.components.get(id)!.backId = back;
		for (const [map, urls] of [
			[state.faces, faces],
			[state.backs, images]
		] as const) {
			prune(map, new Set(urls.keys()));
			for (const [id, url] of urls) if (!map.has(id)) map.set(id, new Artwork(url));
		}
		return hands;
	}
	return { cards, covers, piles, apply };
}
