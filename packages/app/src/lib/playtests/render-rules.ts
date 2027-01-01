import { createCardRenderer } from '$lib/card-renderer';
import { compileTable, setupReferences, tableReferencedDeckNames } from '@svg-table/table/setup';
import { cardArtwork, tableLayout } from '@svg-table/table/rules';
import type { ProjectSnapshot } from '$lib/collaboration';
import { svgElementToTable, type Table } from '../../routes/games/[gameName]/setup/table';
import { loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';
import { snapshotTable } from '$lib/play/snapshot-deck';
import { browserDeck, deckCards } from '$lib/play/browser-deck';
import { backgroundSize, faceSize } from './rules-publication';

export function sizeFace(svg: SVGSVGElement) {
	const { width, height, cardWidth, cardHeight } = faceSize(svg);
	if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${cardWidth} ${cardHeight}`);
	svg.setAttribute('width', String(width));
	svg.setAttribute('height', String(height));
	return svg;
}

export function backgroundSvg(svg: Element, table: Table) {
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

export async function renderRules(projectName: string, snapshot: ProjectSnapshot) {
	const root = snapshotTable(snapshot, loadSvgTemplate);
	const table = svgElementToTable(root);
	const renderer = createCardRenderer(projectName, snapshot);
	const images = new Map<string, HTMLCanvasElement>();
	async function asset(svg: SVGSVGElement) {
		const canvas = await renderer.render(sizeFace(svg), true);
		const id = String(images.size);
		images.set(id, canvas);
		return id;
	}
	try {
		images.set('background', await renderer.render(backgroundSvg(root, table)));
		const decks = [];
		for (const deckName of tableReferencedDeckNames(table)) {
			const definitions = deckCards(browserDeck(snapshot, deckName), asset);
			const cards = await Promise.all(
				definitions.map(async ({ front, back, ...card }) => ({
					...card,
					front: await front(),
					back: await back()
				}))
			);
			decks.push({ deckName, cards });
		}
		const setupData = compileTable(table, decks);
		return {
			layout: { ...tableLayout(table), images, background: 'background' },
			physical: { gameId: projectName, table: setupData, art: cardArtwork(decks) },
			preview: {
				generated: { table, setup: setupReferences(table) },
				setupData,
				labels: new Map<string, string>()
			}
		};
	} finally {
		renderer.destroy();
	}
}
