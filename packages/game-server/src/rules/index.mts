import type { RulesSetup } from '@svg-table/table/rules';
import { createRuntime } from '@digitable/rules-runtime';
import { game as western } from '@digitable/western-cards/game';
import { game as westernDraft } from './draft.mjs';
import runtime from '../sync/runtime';
import type { BoardGameRoomState } from '../sync/schema/MyRoomState';

const registry = new Map([
	[westernDraft.name, runtime.register(createRuntime(westernDraft))],
	[western.name, runtime.register(createRuntime(western))]
]);

export function createRules(setup: RulesSetup, numPlayers: number, room: BoardGameRoomState) {
	const create = registry.get(setup.gameId);
	if (!create) throw new Error('Unknown rules game');
	return create(setup, numPlayers, room);
}
