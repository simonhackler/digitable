import type { Texture } from 'pixi.js';
import { createCardRenderer } from '$lib/card-renderer';
import { tableReferencedDeckNames } from '$lib/play/table-play';
import type { ProjectSnapshot } from '$lib/collaboration';
import { createCardLoader } from '$lib/play/pixi-card-loader';
import { loadRequiredTableSnapshot, type LocalTable } from '$lib/play/table-surface';
import { exportProjectSnapshotForPlaytest } from './project-transfer';
import { cardFields } from './card-fields';

function compactFace(texture: Texture) {
	const source = texture.source.resource;
	if (!(source instanceof HTMLCanvasElement)) throw new Error('Missing card canvas.');
	const canvas = document.createElement('canvas');
	canvas.width = 250;
	canvas.height = Math.min(500, Math.round((250 * source.height) / source.width));
	const ctx = canvas.getContext('2d')!;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
	return canvas.toDataURL('image/webp', 0.8);
}

async function renderBackground(
	projectName: string,
	snapshot: ProjectSnapshot,
	{ customTableSvg, table }: LocalTable
) {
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
	const scale = Math.min(2, 2048 / Math.max(width, height));
	if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
	svg.setAttribute('width', String(Math.max(1, Math.round(width * scale))));
	svg.setAttribute('height', String(Math.max(1, Math.round(height * scale))));
	const renderer = createCardRenderer(projectName, snapshot);
	try {
		const canvas = await renderer.render(svg);
		return canvas.toDataURL('image/webp', 0.9);
	} finally {
		renderer.destroy();
	}
}

export async function renderRules(projectName: string, snapshot: ProjectSnapshot, gameId: string) {
	const loaded = loadRequiredTableSnapshot(snapshot);
	if (loaded.error) throw new Error(loaded.error.message);
	const { table } = loaded.data;
	const background = await renderBackground(projectName, snapshot, loaded.data);
	const files = await exportProjectSnapshotForPlaytest(snapshot, ['game-metadata']);
	const loader = createCardLoader(projectName, snapshot);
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
					front: compactFace(await card.front()),
					back: compactFace(await card.back())
				}))
			);
			decks.push({ deckName, cards });
		}
		return { rules: { gameId, table, decks, background }, files };
	} finally {
		loader.destroy();
	}
}
