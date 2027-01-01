import { member, optional } from '$lib/collaboration/dependencies';
import type { PageLoad } from './$types';

export const load = (({ data }) => ({
	...data,
	projectNeeds: {
		registry: optional(member('feedback/playtests.json'))
	}
})) satisfies PageLoad;
