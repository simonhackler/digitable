import { member, optional } from '$lib/collaboration/dependencies';
import type { LayoutLoad } from './$types';

export const load = (({ params }) => ({
	componentNeeds: {
		front: optional(member(`components/${params.deckName}/front.svg`)),
		back: optional(member(`components/${params.deckName}/back.svg`)),
		data: optional(member(`components/${params.deckName}/data.csv`))
	}
})) satisfies LayoutLoad;
