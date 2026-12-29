import type { PlayAction, TableNode, TableState } from './index';
import type { LoadedDeck, Table, TableSlot } from './setup';

export type CardArt<Image = string> = { width: number; height: number; front?: Image; back: Image };
export type RulesSetup = {
	gameId: string;
	table: TableState;
	art: Record<string, Required<CardArt>>;
};

export type RulesChoice = { id: string } & (
	| PlayAction
	| { type: 'button'; label: string; cardIds?: string[] }
);
export type RulesView = {
	revision: number;
	seat: string;
	hand: string[];
	choices: RulesChoice[];
	status: string;
	// Live play only: the player's public session and the visible card alias.
	play?: { playerId: string; cardId: string };
};
export type RulesRequest = { revision: number; id: string };
export type RulesLayout = { table: Table; customTableSvg: string | null };

// Only public containers with a physical position can receive a play.
export function isPlayTarget(node: TableNode | undefined, rootId: string) {
	if (!node?.container || node.hand || node.visible === false) return false;
	if (node.stack && !node.container.children.length) return false;
	return (
		node.id !== rootId || !node.locked || node.width !== undefined || node.height !== undefined
	);
}

export function cardArtwork(decks: LoadedDeck<{ id: string } & Required<CardArt>>[]) {
	const art: RulesSetup['art'] = Object.create(null);
	for (const { cards } of decks) {
		for (const { id, width, height, front, back } of cards) {
			if (Object.hasOwn(art, id)) throw new Error('Card IDs must be unique across decks.');
			art[id] = { width, height, front, back };
		}
	}
	return art;
}

// Only pixels and geometry are public. Never embed authored SVG or card references.
export function tableLayout(table: Table, background: string | null): RulesLayout {
	const { width, height } = table.table;
	return {
		table: {
			version: 1,
			table: table.table,
			placements: [],
			slots: table.slots.map(({ id, x, y, width, height, rotation, layout }): TableSlot => ({
				id,
				x,
				y,
				width,
				height,
				rotation,
				layout,
				label: '',
				acceptedDeckNames: [],
				acceptedCardIds: [],
				contents: []
			}))
		},
		customTableSvg: background
			? `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="${width}" height="${height}" href="${background}"/></svg>`
			: null
	};
}
