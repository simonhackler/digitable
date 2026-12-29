import { env } from '$env/dynamic/private';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => ({ rulesEnabled: env.RULES_ENABLED === '1' });
