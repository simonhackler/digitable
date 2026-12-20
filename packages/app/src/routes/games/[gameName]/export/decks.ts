import { decodeText, serializeProjectMember, type ProjectSnapshot } from '$lib/collaboration';
import { loadSpreadsheetDataFromDocument } from '../data-loader';
import { getSvgDataMap, loadSvgTemplate } from '../svg-helpers';

/** Copies share their row until a renderer actually needs a face. */
export function exportDecks(snapshot: ProjectSnapshot) {
	const decks = [];
	for (const member of snapshot.members('component-svg')) {
		if (!member.path.endsWith('/front.svg')) continue;
		const name = member.path.split('/')[1];
		const reverse = snapshot.member('component-svg', `components/${name}/back.svg`);
		const data = snapshot.member('component-data', `components/${name}/data.csv`);
		if (!reverse || !data) continue;

		const front = loadSvgTemplate(
			decodeText(serializeProjectMember('component-svg', member.document))
		);
		const back = loadSvgTemplate(
			decodeText(serializeProjectMember('component-svg', reverse.document))
		);
		const sheet = loadSpreadsheetDataFromDocument(getSvgDataMap(front, back), name, data.document);
		if (sheet.error) throw new Error(sheet.error.message);
		const headers = sheet.data.cols.map((column) => column.title as string);
		const id = headers.indexOf('id');
		const copies = headers.indexOf('Copies');
		const rows = sheet.data.data.flatMap((row) => {
			if (row[id]?.trim() === 'template') return [];
			return Array.from({ length: row[copies] ? parseInt(row[copies]) : 1 }, () => row);
		});
		if (rows.length) decks.push({ name, front, back, headers, rows, cols: sheet.data.cols });
	}
	return decks;
}
