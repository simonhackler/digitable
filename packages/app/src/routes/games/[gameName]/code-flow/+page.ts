import { member, optional } from '$lib/collaboration/dependencies';
import type { PageLoad } from './$types';

export const ssr = false;

export const load = (() => ({
	projectNeeds: {
		game: optional(member('game.ts')),
		table: optional(member('setup/table.svg'))
	}
})) satisfies PageLoad;
