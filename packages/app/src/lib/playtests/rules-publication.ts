import { analyze } from '$lib/code-flow/source';
import { ruleTitle, statusLabels, type RuleKey } from '$lib/code-flow/rules';
import type { ProjectSnapshot } from '$lib/collaboration';
import { svgFileMaterializer } from '$lib/collaboration/svg-file';
import { gameMetadataMaterializer } from '$lib/collaboration/game-metadata';
import { tableLayout } from '@svg-table/table/rules';
import {
	compileTable,
	generateSetup,
	tableReferencedDeckNames,
	tableSlotCellCount,
	type LoadedDeck
} from '@svg-table/table/setup';
import { svgElementToTable } from '../../routes/games/[gameName]/setup/table';
import { cardFields } from './card-fields';
import z from 'zod';

export type PlayMode = 'freeform' | 'rules';
export type ArtworkSlot = { cardId?: string; side: 'front' | 'back' | 'background' };
export type ArtworkEntry = ArtworkSlot & {
	width: number;
	height: number;
	cardWidth?: number;
	cardHeight?: number;
};

const mib = 1024 * 1024;
const bytes = (value: string) => new TextEncoder().encode(value).length;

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
// An authored shuffle uses Math.random in the freeform compiler. Rules games
// must shuffle in setup, with the match seed, never at publication time.
const deck = { deckName: id, type: z.literal('deck'), shuffle: z.literal(false).optional() };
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
const tableSchema = z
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

export function rulesReadiness(snapshot: ProjectSnapshot) {
	const metadata = snapshot.member('game-metadata', 'game.json')?.document;
	if (!metadata) throw new Error('Add game.json to the project.');
	if (bytes(gameMetadataMaterializer.serialize(metadata)) > 65536)
		throw new Error('game.json exceeds 64 KiB.');
	const source = snapshot.member('code-flow', 'game.ts')?.document.content;
	if (!source?.trim()) throw new Error('Add game rules in Code Flow.');
	if (bytes(source) > 2 * mib) throw new Error('game.ts exceeds 2 MiB.');
	if (!snapshot.member('table-setup', 'setup/table.svg'))
		throw new Error('Save a table in Setup before publishing.');

	// Syntax inspection only. Type checking and all project code run in isolation.
	const flow = analyze(source);
	const game = flow.elements.game;
	for (const item of Object.values(flow.elements)) {
		for (const [key, rule] of Object.entries(item.rules)) {
			if (rule.status === 'missing' || rule.status === 'review')
				throw new Error(
					`${item.label || item.key} · ${ruleTitle(key as RuleKey)}: ${statusLabels[rule.status]}.`
				);
		}
	}
	if (!game || flow.issues.length)
		throw new Error(
			`Check game.ts in Code Flow: ${flow.issues[0]?.slice(0, 180) ?? 'Missing game.'}`
		);
	if (game.rules.setup?.status !== 'implemented' || game.rules.playerView?.status !== 'implemented')
		throw new Error('Implement setup and playerView in game.ts.');
	const { minPlayers, maxPlayers } = game;
	if (
		!minPlayers ||
		!maxPlayers ||
		!Number.isInteger(minPlayers) ||
		!Number.isInteger(maxPlayers) ||
		minPlayers > maxPlayers ||
		minPlayers < metadata.players.min ||
		maxPlayers > metadata.players.max
	)
		throw new Error('Set a player range in game.ts within the limits in game.json.');
	return { minPlayers, maxPlayers, source };
}

export function backgroundSize({ width, height }: { width: number; height: number }) {
	const scale = Math.min(2, 2048 / Math.max(width, height));
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale))
	};
}

export function template(snapshot: ProjectSnapshot, deck: string, side: 'front' | 'back') {
	const path = `components/${deck}/${side}.svg` as const;
	const member = snapshot.member('component-svg', path);
	if (!member) throw new Error(`Missing ${path}.`);
	return svgFileMaterializer.serialize(member.document);
}

function faceSize(root: Element) {
	const box = root
		.getAttribute('viewBox')
		?.trim()
		.split(/[,\s]+/)
		.map(Number);
	const width = box?.[2] ?? parseFloat(root.getAttribute('width') ?? '');
	const height = box?.[3] ?? parseFloat(root.getAttribute('height') ?? '');
	if (!dimension.safeParse(width).success || !dimension.safeParse(height).success)
		throw new Error('Check the card template dimensions.');
	return {
		width: 250,
		height: Math.max(1, Math.min(500, Math.round((250 * height) / width))),
		cardWidth: width,
		cardHeight: height
	};
}

export function rulesInputs(snapshot: ProjectSnapshot, parse: (source: string) => Element) {
	const readiness = rulesReadiness(snapshot);
	const setup = snapshot.member('table-setup', 'setup/table.svg')!;
	const root = parse(svgFileMaterializer.serialize(setup.document));
	const groups = new Set<string>();
	const lengths = new Map<string, number>();
	for (const el of Array.from(root.getElementsByTagName('*'))) {
		const kind = el.getAttribute('data-digitable-kind');
		if (kind !== 'slot' && kind !== 'placement') continue;
		const key = el.getAttribute('id');
		if (!key || groups.has(key)) throw new Error('Give every table object a unique ID.');
		groups.add(key);
		for (const attr of ['data-card-ids', 'data-accepted-card-ids', 'data-accepted-deck-names']) {
			const value = el.getAttribute(attr);
			if (value) z.array(id).max(4096).parse(JSON.parse(value));
		}
		const contents = el.getAttribute('data-slot-contents');
		if (contents)
			lengths.set(key, z.array(z.unknown()).max(4096).parse(JSON.parse(contents)).length);
	}
	const authored = svgElementToTable(root);
	if (
		groups.size !== authored.placements.length + authored.slots.length ||
		authored.slots.some((slot) => (slot.contents?.length ?? 0) !== (lengths.get(slot.id) ?? 0))
	)
		throw new Error('Check the placements and slot contents in setup/table.svg.');
	if (!tableSchema.safeParse(authored).success)
		throw new Error('Check table geometry and move any initial shuffle into game.ts.');
	const bindings = generateSetup(authored);
	if (bytes(bindings) + bytes(readiness.source) > 2 * mib)
		throw new Error('game.ts and generated setup exceed 2 MiB.');

	const entries: ArtworkEntry[] = [{ side: 'background', ...backgroundSize(authored.table) }];
	const decks: LoadedDeck[] = [];
	const ids = new Set<string>();
	for (const deckName of tableReferencedDeckNames(authored)) {
		const fields = cardFields(snapshot, deckName);
		if (!fields.size) throw new Error(`Missing or empty components/${deckName}/data.csv.`);
		if (entries.length + 2 * fields.size > 4096) throw new Error('Artwork exceeds 4096 slots.');
		const front = parse(template(snapshot, deckName, 'front'));
		const back = parse(template(snapshot, deckName, 'back'));
		const sizes = { front: faceSize(front), back: faceSize(back) };
		const { cardWidth: width, cardHeight: height } = sizes.front;
		const cards = [];
		for (const [cardId, row] of fields) {
			if (ids.has(cardId) || !id.safeParse(cardId).success)
				throw new Error(`Duplicate or invalid card ID in ${deckName}.`);
			if (!z.record(id, z.string().max(4096)).safeParse(row).success)
				throw new Error(`Check fields for ${deckName} card ${cardId}.`);
			ids.add(cardId);
			cards.push({ id: cardId, width, height, fields: row });
			for (const side of ['front', 'back'] as const)
				entries.push({ cardId, side, ...sizes[side], cardWidth: width, cardHeight: height });
		}
		decks.push({ deckName, cards });
	}
	const cells = authored.slots.reduce((sum, slot) => sum + tableSlotCellCount(slot), 0);
	if (
		1 + cells + authored.slots.length + ids.size > 4096 ||
		authored.slots.reduce(
			(sum, s) =>
				sum + (1 + tableSlotCellCount(s)) * (s.acceptedDeckNames.length + s.acceptedCardIds.length),
			0
		) > 32768
	)
		throw new Error('The table has too many cards, slots or restrictions.');
	const table = compileTable(authored, decks);
	if (Object.keys(table.nodes).length > 4096 || bytes(JSON.stringify(table)) > 2 * mib)
		throw new Error('The compiled table exceeds the publication limits.');
	return { table, layout: tableLayout(authored, null), ...readiness, bindings, entries };
}
