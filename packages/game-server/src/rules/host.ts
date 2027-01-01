import type { Execution, Submission } from '@digitable/rules-runtime';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { job, JobError } from '@digitable/rules-protocol/client';
import { sha256, type Publication } from '@svg-table/db/rules';

const failures = new Map<string, { count: number; until: number }>();

export function executor(publication: Publication, numPlayers: number, seed: string) {
	const { setup, game, bundle, bundleDigest, runnerDigest } = publication;
	async function call(
		op: 'move' | 'initialize' | 'restore',
		signal: AbortSignal,
		previous?: Execution,
		submission?: Submission
	) {
		const fault = failures.get(bundleDigest);
		if (
			process.env.RULES_ENABLED !== '1' ||
			process.env.RULES_RUNNER_DIGEST !== runnerDigest ||
			sha256(bundle) !== bundleDigest ||
			(fault && fault.count >= 3 && fault.until > Date.now())
		)
			throw new Error('Rules unavailable');
		const input = previous
			? { checkpoint: previous.checkpoint, ...(submission && { submission }) }
			: { table: setup.table, numPlayers, seed };
		try {
			const raw = await job(op, input, bundle, { signal, bundleDigest, runnerDigest });
			const value = parseJson(raw);
			const result =
				op === 'move' && value === null
					? null
					: validateExecution(value, { game, numPlayers, setup, previous, op, seed });
			failures.delete(bundleDigest);
			return result;
		} catch (error) {
			if (
				!signal.aborted &&
				!(error instanceof JobError && ['unavailable', 'busy'].includes(error.code))
			) {
				const count = fault && fault.until > Date.now() ? fault.count + 1 : 1;
				if (failures.size >= 1024) failures.delete(failures.keys().next().value!);
				failures.set(bundleDigest, { count, until: Date.now() + 60000 });
			}
			throw new Error('Rules unavailable');
		}
	}
	return {
		initialize: (signal: AbortSignal) => call('initialize', signal),
		restore: (previous: Execution, signal: AbortSignal) => call('restore', signal, previous),
		move: (previous: Execution, submission: Submission, signal: AbortSignal) =>
			call('move', signal, previous, submission)
	};
}
