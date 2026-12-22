// Public catalog only. The generated setup and game implementation stay server-side.
type GameInfo = {
	label: string;
	minPlayers: number;
	maxPlayers: number;
};

export const games: Record<string, GameInfo> = {
	'western-draft': {
		label: 'Western Cards — four-card draft',
		minPlayers: 2,
		maxPlayers: 2
	},
	'western-cards': {
		label: 'Western Cards — Shootout',
		minPlayers: 2,
		maxPlayers: 2
	}
};
