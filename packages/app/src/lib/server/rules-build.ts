import { randomUUID } from 'node:crypto';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { job } from '@digitable/rules-protocol/client';
import { sha256 } from '@svg-table/db/rules';
import type { RulesSetup } from '@svg-table/table/rules';
import type { Input } from './rules-store';

export async function preflight(
	input: Input,
	art: RulesSetup['art'],
	bundle: Uint8Array,
	signal: AbortSignal
) {
	const runnerDigest = process.env.RULES_RUNNER_DIGEST;
	if (process.env.RULES_ENABLED !== '1' || !runnerDigest) throw new Error('Rules unavailable');
	const bundleDigest = sha256(bundle);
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
	return { setup, bundleDigest, runnerDigest };
}
