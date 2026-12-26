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
export function presentation(setup: RulesSetup, state: BoardGameRoomState) {
	let previous = new Map<string, { alias: string; hand?: string }>();
	const covers = new Map<string, string>();
	const piles = new Map<string, string[]>();
	const samples = new Map<string | undefined, string>();
	for (const node of Object.values(setup.table.nodes)) {
		if (!node.stack || !node.container?.children.length) continue;
		const definition = setup.table.nodes[node.container.children[0]].card?.definitionId;
		if (definition) samples.set(node.deckName, definition);
	}

	return (source: TableState) => {
		const table: TableState = { rootId: source.rootId, nodes: Object.create(null) };
		const cards = new Map<string, { alias: string; hand?: string }>();
		const backs = new Map<string, string>();
		const faces = new Set<string>();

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
			if (!state.backs.has(back)) state.backs.set(back, new Artwork(art.back));
			if (!pile) {
				faces.add(id);
				if (!state.faces.has(id)) state.faces.set(id, new Artwork(art.front));
			}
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
				const prior = previous.get(id);
				const alias =
					prior && (hand === undefined || hand === prior.hand) ? prior.alias : opaqueId();
				cards.set(id, { alias, hand });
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
			const slots = piles.get(id) ?? [];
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
		previous = cards;
		const hands = projectTable(table, state);
		for (const [id, back] of backs) state.components.get(id)!.backId = back;
		prune(state.faces, faces);
		prune(state.backs, new Set(backs.values()));
		return { cards, hands };
	};
}
