import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Execution } from '../../packages/rules-runtime/src';
import type { TableState } from '../../packages/table/src';

// Both process harnesses replay the same trusted Bun executions.
export function* scenarios(dir: string) {
	for (const name of ['crazy-eights', 'western-cards', 'western-draft']) {
		const { setup: table, states }: { setup: TableState; states: Execution[] } = JSON.parse(
			readFileSync(join(dir, `${name}.json`), 'utf8')
		);
		const { ctx, plugins } = states[0].checkpoint.state;
		const input = { table, numPlayers: ctx.numPlayers, seed: plugins.random.data.seed };
		yield { name, input, states };
	}
}

export function projectSources(name: string) {
	const root = join(import.meta.dirname, '../..');
	const draft = name === 'western-draft';
	const project = join(root, 'projects', draft ? 'western-cards' : name);
	const source = draft
		? readFileSync(join(root, 'packages/game-server/src/rules/draft.mts'), 'utf8').replace(
				'@digitable/western-cards/setup',
				'./setup/setup.generated'
			)
		: readFileSync(join(project, 'game.ts'), 'utf8');
	return { source, bindings: readFileSync(join(project, 'setup/setup.generated.ts'), 'utf8') };
}

// Simultaneous offers are taken from the same revision, before either move.
export function offers({ checkpoint, seats }: Execution) {
	const { ctx, _stateID: revision } = checkpoint.state;
	const players = ctx.phase === 'inspect' ? ['0', '1'] : [ctx.currentPlayer];
	return players.map((seat) => {
		const { move, args } = seats[seat].actions[0];
		return { seat, revision, action: { move, args } };
	});
}
