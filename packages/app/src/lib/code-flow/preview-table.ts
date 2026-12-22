import { compileTable, setupReferences, tableReferencedDeckNames } from '@svg-table/table/setup';
import type { ProjectSession } from '$lib/collaboration';
import { cardFields } from '$lib/playtests/card-fields';
import { createCardLoader } from '$lib/play/pixi-card-loader';
import { loadRequiredTableSnapshot } from '$lib/play/table-surface';

export async function previewTable(session: ProjectSession, gameName: string) {
	const snapshot = await session.snapshot();
	if (snapshot.error) throw new Error(snapshot.error.message);
	const loaded = loadRequiredTableSnapshot(snapshot.data);
	if (loaded.error) throw new Error(loaded.error.message);
	const { table } = loaded.data;
	const loader = createCardLoader(gameName, snapshot.data);
	const labels = new Map<string, string>();
	try {
		const decks = [];
		for (const deckName of tableReferencedDeckNames(table)) {
			const cards = await loader.load(deckName);
			const fields = cardFields(snapshot.data, deckName);
			decks.push({
				deckName,
				cards: cards.map(({ id, width, height }) => ({ id, width, height, fields: fields.get(id) }))
			});
			for (const [index, [id, row]] of [...fields].entries()) {
				const name = row.name || row.Name || row.Nickname || row.nickname;
				const effect = row.effect_zone;
				const die = row.dice_value || row.dice_image?.match(/^dice_(\d+)\./)?.[1];
				const description = [effect, die && `Die ${die}`].filter(Boolean).join(' · ');
				labels.set(id, name || description || `${deckName} #${index + 1}`);
			}
		}
		return {
			generated: { table, setup: setupReferences(table) },
			setupData: compileTable(table, decks),
			labels
		};
	} finally {
		loader.destroy();
	}
}

export type PreviewTable = Awaited<ReturnType<typeof previewTable>>;
