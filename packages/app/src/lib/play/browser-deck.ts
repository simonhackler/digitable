import { spreadsheetDataFromCsv } from '../../routes/games/[gameName]/data-loader';
import { getSvgDataMap, loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';
import type { ProjectSnapshot } from '$lib/collaboration';
import { snapshotDeck } from './snapshot-deck';
import { createFaceLoader } from '$lib/card-renderer';

export function prepareDeck(deck: ReturnType<typeof snapshotDeck<SVGSVGElement>>) {
	const { front, back, sheet } = deck;
	const { cols, data } = spreadsheetDataFromCsv(getSvgDataMap(front, back), sheet);
	const headers = cols.map((column) => column.title as string);
	return { ...deck, headers, cols, rows: data };
}

export function browserDeck(snapshot: ProjectSnapshot, name: string) {
	return prepareDeck(snapshotDeck(snapshot, name, loadSvgTemplate));
}

type Deck = Pick<ReturnType<typeof browserDeck>, 'front' | 'back' | 'headers' | 'rows' | 'fields'>;

export function deckCards<T>(deck: Deck, render: (svg: SVGSVGElement) => Promise<T>) {
	const { front, back, headers, rows } = deck;
	const box = front.viewBox.baseVal;
	const width = box.width || parseFloat(front.getAttribute('width') ?? '') || 1;
	const height = box.height || parseFloat(front.getAttribute('height') ?? '') || 1;
	const frontFace = createFaceLoader(front, headers, '', render);
	const backFace = createFaceLoader(back, headers, 'back_', render);
	return rows.map((row) => ({
		id: row[0],
		width,
		height,
		fields: deck.fields.get(row[0]),
		front: () => frontFace(row),
		back: () => backFace(row)
	}));
}
