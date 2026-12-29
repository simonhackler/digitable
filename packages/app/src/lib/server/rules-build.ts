import { randomUUID } from 'node:crypto';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { job } from '@digitable/rules-protocol/client';
import { sha256 } from '@svg-table/db/rules';
import type { RulesSetup } from '@svg-table/table/rules';
import type { materialize } from './rules-input';

export async function buildPublication(
	input: Awaited<ReturnType<typeof materialize>>,
	art: RulesSetup['art'],
	signal: AbortSignal,
	checking: () => Promise<void>
) {
	const runnerDigest = process.env.RULES_RUNNER_DIGEST;
	if (process.env.RULES_ENABLED !== '1' || !runnerDigest) throw new Error('Rules unavailable');
	const files = [
		{ path: 'game.ts', data: Buffer.from(input.source) },
		{ path: 'setup/setup.generated.ts', data: Buffer.from(input.bindings) }
	];
	const source = Buffer.concat(files.map((file) => file.data));
	if (source.length > 2 * 1024 ** 2) throw new Error('Rules source too large');
	const bundle = await job(
		'build',
		{ files: files.map(({ path, data }) => ({ path, bytes: data.length })) },
		source,
		{ signal }
	);
	const bundleDigest = sha256(bundle);
	await checking();
	const setup: RulesSetup = { gameId: '', table: input.table, art };
	for (let numPlayers = input.minPlayers; numPlayers <= input.maxPlayers; numPlayers++) {
		const seed = randomUUID();
		const result = await job('preflight', { table: input.table, numPlayers, seed }, bundle, {
			signal,
			runnerDigest,
			bundleDigest
		});
		const execution = validateExecution(parseJson(result), {
			op: 'initialize',
			game: setup.gameId,
			numPlayers,
			setup,
			seed
		});
		setup.gameId = execution.checkpoint.game;
	}
	return { game: setup.gameId, bundle, bundleDigest };
}
