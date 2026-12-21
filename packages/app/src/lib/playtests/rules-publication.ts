import { setupValidators } from 'boardgame-server/src/rules/setups.mjs';
import type { RulesLayout, RulesSetup } from '@svg-table/table/rules';
import { compileTable, tableSlotCellCount } from '@svg-table/table/setup';
import z from 'zod';

export type PlayMode = 'freeform' | 'rules';

const id = z
	.string()
	.min(1)
	.max(128)
	.refine((value) => !Object.hasOwn(Object.prototype, value));
const dimension = z.number().positive().max(100_000);
const coordinate = z.number().min(-100_000).max(100_000);
const pose = {
	id,
	variable: z.string().max(128).optional(),
	label: z.string().max(256),
	x: coordinate,
	y: coordinate,
	rotation: coordinate
};
const deck = { deckName: id, type: z.literal('deck'), shuffle: z.boolean().optional() };
const card = { deckName: id, type: z.literal('card'), cardId: id };
const cellIndex = z.int().nonnegative().max(4095).optional();
const count = z.int().positive().max(256);
const gap = coordinate.nonnegative();
const cardSize = z.enum(['content-card', 'deck-card']);
const layout = z.discriminatedUnion('mode', [
	z.object({ mode: z.literal('free') }),
	z.object({ mode: z.literal('horizontal-flex'), visibleCount: count, gap, cardSize }),
	z.object({ mode: z.literal('grid'), rows: count, columns: count, gapX: gap, gapY: gap, cardSize })
]);
const slot = z
	.object({
		...pose,
		rotation: coordinate.optional(),
		width: dimension,
		height: dimension,
		acceptedDeckNames: z.array(id),
		acceptedCardIds: z.array(id),
		layout: layout.optional(),
		contents: z
			.array(
				z.discriminatedUnion('type', [
					z.object({ ...deck, cellIndex }),
					z.object({ ...card, cellIndex })
				])
			)
			.optional()
	})
	.refine(({ layout, width, height }) => {
		if (layout?.mode === 'grid') {
			return width > (layout.columns - 1) * layout.gapX && height > (layout.rows - 1) * layout.gapY;
		}
		return layout?.mode !== 'horizontal-flex' || width > (layout.visibleCount - 1) * layout.gap;
	});
const table = z
	.object({
		version: z.literal(1),
		table: z.object({
			presetId: z.enum(['two-player', 'four-player', 'six-player', 'square', 'custom']),
			width: dimension,
			height: dimension
		}),
		placements: z
			.array(
				z.discriminatedUnion('type', [
					z.object({ ...pose, ...deck, empty: z.boolean().optional(), cardIds: z.array(id) }),
					z.object({ ...pose, ...card })
				])
			)
			.max(4096),
		slots: z.array(slot).max(256)
	})
	.refine(
		({ slots }) => slots.reduce((total, slot) => total + tableSlotCellCount(slot), 0) <= 4096
	);

const prefix = 'data:image/webp;base64,';
const webp = z
	.string()
	.min(48)
	.startsWith(prefix)
	.refine((value) => {
		const encoded = value.slice(prefix.length);
		if (encoded.length % 4 || !/^[A-Za-z0-9+/]{20,}={0,2}$/.test(encoded)) return false;
		const header = atob(encoded.slice(0, 20));
		return header.startsWith('RIFF') && header.slice(8) === 'WEBPVP8';
	});
const face = webp.max(100_000);
export const rulesPublication = z.object({
	gameId: id.refine((value) => Object.hasOwn(setupValidators, value)),
	table,
	background: webp.max(4_000_000).nullable(),
	decks: z.array(
		z.object({
			deckName: id,
			cards: z.array(
				z.object({
					id,
					width: dimension,
					height: dimension,
					front: face,
					back: face,
					fields: z.record(id, z.string().max(4096)).optional()
				})
			)
		})
	)
});

export function publishRules({
	gameId,
	table,
	decks,
	background
}: z.infer<typeof rulesPublication>): {
	rules: RulesSetup;
	rulesLayout: RulesLayout;
} {
	const art: RulesSetup['art'] = {};
	for (const { cards } of decks) {
		for (const { id, width, height, front, back } of cards) {
			if (Object.hasOwn(art, id)) throw new Error('Card IDs must be unique across decks.');
			art[id] = { width, height, front, back };
		}
	}
	const state = compileTable(table, decks);
	setupValidators[gameId](state);

	// Only validated pixels and geometry are public. Never embed authored SVG or card references.
	const { width, height } = table.table;
	const rulesLayout: RulesLayout = {
		table: {
			version: 1,
			table: table.table,
			placements: [],
			slots: table.slots.map(({ id, x, y, width, height, rotation, layout }) => ({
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
	return { rules: { gameId, table: state, art }, rulesLayout };
}
