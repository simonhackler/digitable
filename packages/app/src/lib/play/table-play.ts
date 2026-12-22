import type { LoadedDeck as SetupDeck } from '@svg-table/table/setup';
import type { ParsedSvg } from './initComponent';
export type LoadedDeck = SetupDeck<ParsedSvg>;
export {
	TABLE_NODE_ID,
	buildTablePlayPlan,
	buildTableInitPayload,
	tableReferencedDeckNames,
	type TablePlayItem,
	type TablePlayPlan
} from '@svg-table/table/setup';
