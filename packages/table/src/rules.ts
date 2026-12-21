import type { PlayAction, TableState } from './index';
import type { Table } from './setup';

export type CardArt<Image = string> = { width: number; height: number; front?: Image; back: Image };
export type RulesSetup = {
	gameId: string;
	table: TableState;
	art: Record<string, Required<CardArt>>;
};

export type RulesChoice = { id: string } & (
	| PlayAction
	| { type: 'button'; label: string; cardIds?: string[] }
);
export type RulesView = {
	revision: number;
	seat: string;
	table: TableState;
	// Indices are local to this view: repeated backs are sent only once.
	art: Record<string, CardArt<number>>;
	images: string[];
	choices: RulesChoice[];
	status: string;
	rejected?: boolean;
};
export type RulesRequest = { revision: number; id: string };
export type RulesLayout = { table: Table; customTableSvg: string | null };
