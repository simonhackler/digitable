import { children, slotAccepts, type TableState } from '@svg-table/table';
import { grid, stack } from '@svg-table/table/setup';
import { setup } from '@digitable/western-cards/setup';

export function westernBindings(table: TableState) {
	const deck = stack(table, setup.drawPile);
	const discard = stack(table, setup.discardPile);
	const rows = [grid(table, setup.tableau1), grid(table, setup.tableau2)];
	if (table.nodes['rules:packet']) throw new Error('Reserved draft node ID');
	if (deck.container.children.length < 12) throw new Error('drawPile needs at least 12 cards.');
	if (discard.container.children.length || discard.deckName !== deck.deckName)
		throw new Error('discardPile must be an empty stack for the same deck as drawPile.');
	for (const row of rows) {
		if (
			!slotAccepts(row.slot, deck.deckName) ||
			row.container.children.length !== 4 ||
			row.container.children.some((cell) => children(table, cell).length)
		)
			throw new Error(
				'tableau1 and tableau2 must be empty four-cell grids accepting the draw pile.'
			);
	}
	return { discard: discard.id, rows: rows.map((row) => row.id) };
}

export const setupValidators: Record<string, (table: TableState) => void> = {
	'western-draft': westernBindings
};
