import type { Texture } from 'pixi.js';
import { createCardRenderer } from '$lib/card-renderer';
import { compileTable, setupReferences, tableReferencedDeckNames } from '@svg-table/table/setup';
import { cardArtwork, tableLayout } from '@svg-table/table/rules';
import type { ProjectSnapshot } from '$lib/collaboration';
import { createCardLoader } from '$lib/play/pixi-card-loader';
import { loadRequiredTableSnapshot, type LocalTable } from '$lib/play/table-surface';
import { cardFields } from './card-fields';
import { backgroundSize } from './rules-publication';

function compactFace(texture: Texture) {
	const source = texture.source.resource;
	if (!(source instanceof HTMLCanvasElement)) throw new Error('Missing card canvas.');
	const canvas = document.createElement('canvas');
	canvas.width = 250;
	canvas.height = Math.min(500, Math.round((250 * source.height) / source.width));
	const ctx = canvas.getContext('2d')!;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
	return canvas;
}

export function backgroundSvg({ customTableSvg, table }: LocalTable) {
	if (!customTableSvg) return null;
	const svg = new DOMParser().parseFromString(customTableSvg, 'image/svg+xml').documentElement;
	if (!(svg instanceof SVGSVGElement)) throw new Error('Invalid table artwork.');
	svg
		.querySelectorAll('[data-digitable-kind="placement"], [data-deck-stack]')
		.forEach((node) => node.remove());
	// Fixed slots contain nested card previews. Keep only the slot and cell outlines.
	for (const slot of svg.querySelectorAll('[data-digitable-kind="slot"]')) {
		for (const child of Array.from(slot.children)) {
			if (child.localName !== 'rect') child.remove();
		}
	}
	const { width, height } = table.table;
	const size = backgroundSize(table.table);
	if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
	svg.setAttribute('width', String(size.width));
	svg.setAttribute('height', String(size.height));
	return svg;
}

async function renderBackground(projectName: string, snapshot: ProjectSnapshot, local: LocalTable) {
	const svg = backgroundSvg(local);
	if (!svg) return null;
	const renderer = createCardRenderer(projectName, snapshot);
	try {
		return await renderer.render(svg);
	} finally {
		renderer.destroy();
	}
}

export async function renderRules(projectName: string, snapshot: ProjectSnapshot) {
	const loaded = loadRequiredTableSnapshot(snapshot);
	if (loaded.error) throw new Error(loaded.error.message);
	const { table } = loaded.data;
	const background = await renderBackground(projectName, snapshot, loaded.data);
	const loader = createCardLoader(projectName, snapshot);
	const images = new Map<string, HTMLCanvasElement>();
	const ids = new Map<Texture, string>();
	function asset(texture: Texture) {
		const cached = ids.get(texture);
		if (cached) return cached;
		const id = String(images.size);
		images.set(id, compactFace(texture));
		ids.set(texture, id);
		return id;
	}
	try {
		const decks = [];
		for (const deckName of tableReferencedDeckNames(table)) {
			const definitions = await loader.load(deckName);
			const fields = cardFields(snapshot, deckName);
			const cards = await Promise.all(
				definitions.map(async (card) => ({
					id: card.id,
					fields: fields.get(card.id),
					width: card.width,
					height: card.height,
					front: asset(await card.front()),
					back: asset(await card.back())
				}))
			);
			decks.push({ deckName, cards });
		}
		if (background) images.set('background', background);
		const setupData = compileTable(table, decks);
		return {
			layout: { ...tableLayout(table), images, background: background ? 'background' : null },
			physical: { gameId: projectName, table: setupData, art: cardArtwork(decks) },
			preview: {
				generated: { table, setup: setupReferences(table) },
				setupData,
				labels: new Map<string, string>()
			}
		};
	} finally {
		loader.destroy();
	}
}
