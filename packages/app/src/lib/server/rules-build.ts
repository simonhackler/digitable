import { randomUUID } from 'node:crypto';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { job } from '@digitable/rules-protocol/client';
import { sha256 } from '@svg-table/db/rules';
import type { RulesSetup } from '@svg-table/table/rules';
import { prepare } from 'boardgame-server/src/sync/runtime';
import type { materialize } from './rules-input';

export async function buildPublication(
	input: Awaited<ReturnType<typeof materialize>>,
	art: RulesSetup['art'],
	signal: AbortSignal,
	images: ReadonlyMap<string, number>,
	checking?: () => Promise<void>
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
	await checking?.();
	// Match the exact base64 expansion and cover deduplication of hosted
	// play without loading the normalized objects back into the app.
	const placeholders = new Map<string, string>();
	function raster(digest: string) {
		const bytes = images.get(digest);
		if (!bytes) throw new Error('Missing artwork');
		const value =
			placeholders.get(digest) ??
			digest.padEnd('data:image/webp;base64,'.length + 4 * Math.ceil(bytes / 3), 'A');
		placeholders.set(digest, value);
		return value;
	}
	const setup: RulesSetup = {
		gameId: '',
		table: input.table,
		art: Object.fromEntries(
			Object.entries(art).map(([id, entry]) => [
				id,
				{ ...entry, front: raster(entry.front), back: raster(entry.back) }
			])
		)
	};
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
		prepare(setup, execution);
	}
	return { game: setup.gameId, bundle, bundleDigest };
}
