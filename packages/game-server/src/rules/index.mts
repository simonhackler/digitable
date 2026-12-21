import type { RulesSetup } from '@svg-table/table/rules';
import { game as western } from '@digitable/western-cards/game';
import { game as westernDraft } from './draft.mjs';
import { register } from './runtime.mjs';

const registry = new Map([
	[westernDraft.name, register(westernDraft)],
	[western.name, register(western)]
]);

export function createRules(setup: RulesSetup, numPlayers: number) {
	const create = registry.get(setup.gameId);
	if (!create) throw new Error('Unknown rules game');
	return create(setup, numPlayers);
}
