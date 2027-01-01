import type { ProjectSnapshot } from '$lib/collaboration';
import { browserDeck } from '$lib/play/browser-deck';

/** Copies share their row until a renderer actually needs a face. */
export function exportDecks(snapshot: ProjectSnapshot) {
	const decks = [];
	for (const member of snapshot.members('component-svg')) {
		if (!member.path.endsWith('/front.svg')) continue;
		const name = member.path.split('/')[1];
		const reverse = snapshot.member('component-svg', `components/${name}/back.svg`);
		const data = snapshot.member('component-data', `components/${name}/data.csv`);
		if (!reverse || !data) continue;

		const { front, back, headers, cols, rows: originals } = browserDeck(snapshot, name);
		const id = headers.indexOf('id');
		const copies = headers.indexOf('Copies');
		const rows = originals.flatMap((row) => {
			if (row[id]?.trim() === 'template') return [];
			return Array.from({ length: row[copies] ? parseInt(row[copies]) : 1 }, () => row);
		});
		if (rows.length) decks.push({ name, front, back, headers, rows, cols });
	}
	return decks;
}
