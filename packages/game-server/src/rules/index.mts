import type { RulesSetup } from '@svg-table/table/rules';
import { westernDraft } from './draft.mjs';
import { register } from './runtime.mjs';

const registry = new Map([[westernDraft.name, register(westernDraft)]]);

export function createRules(setup: RulesSetup, numPlayers: number) {
	const create = registry.get(setup.gameId);
	if (!create) throw new Error('Unknown rules game');
	return create(setup, numPlayers);
}
