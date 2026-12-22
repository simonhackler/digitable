import type { TableState } from '@svg-table/table';
import { westernBindings as shootoutBindings } from '@digitable/western-cards/game';
import { westernBindings } from './draft.mjs';

export const setupValidators: Record<string, (table: TableState) => void> = {
	'western-draft': westernBindings,
	'western-cards': shootoutBindings
};
