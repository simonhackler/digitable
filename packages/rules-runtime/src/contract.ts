import type { Ctx, Game } from 'boardgame.io';
import type { TableState } from '@svg-table/table';

export type TableGameState = { table: TableState };
export type SeatPolicy = {
	status: string;
	faceUp?: string[];
	hidden?: string[];
};
export type TableGame<G extends TableGameState> = Omit<
	Game<G, Record<string, unknown>, TableState>,
	'playerView'
> & {
	playerView(context: { G: G; ctx: Ctx; playerID: string | null }): SeatPolicy;
};
