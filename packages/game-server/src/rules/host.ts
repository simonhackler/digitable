import type { Execution, Submission } from '@digitable/rules-runtime';
import { parseJson, validateExecution } from '@digitable/rules-protocol';
import { job, JobError } from '@digitable/rules-protocol/client';
import { loadPublication, sha256, type Publication } from '@svg-table/db/rules';

const failures = new Map<string, { count: number; until: number }>();
const maxImage = 4 * 1024 ** 2;

// A room holds only its own verified rasters. Never cache an unverified
// response or substitute a URL supplied in a checkpoint.
export async function artifacts(id: string) {
	const publication = await loadPublication(id);
	const { RULES_APP_URL, RULES_INTERNAL_TOKEN } = process.env;
	if (!RULES_APP_URL || !RULES_INTERNAL_TOKEN) throw new Error('Artifact reader unavailable');
	const cache = new Map<string, string>();
	let total = 0;
	const signal = AbortSignal.timeout(30000);
	async function image(digest: string) {
		const hit = cache.get(digest);
		if (hit) return hit;
		if (!/^[a-f0-9]{64}$/.test(digest) || cache.size >= 512) throw new Error('Invalid image index');
		const url = new URL(`/app/api/internal/rules/art/${digest}`, RULES_APP_URL);
		url.searchParams.set('publicationId', id);
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${RULES_INTERNAL_TOKEN}` },
			redirect: 'error',
			signal
		});
		if (!res.ok || !res.body) throw new Error('Unavailable image');
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of res.body) {
			size += chunk.length;
			total += chunk.length;
			if (size > maxImage || total > 8 * 1024 ** 2) throw new Error('Image budget exceeded');
			chunks.push(chunk);
		}
		const data = Buffer.concat(chunks);
		if (!size || sha256(data) !== digest) throw new Error('Invalid image digest');
		const value = `data:image/webp;base64,${data.toString('base64')}`;
		cache.set(digest, value);
		return value;
	}
	for (const entry of Object.values(publication.setup.art)) {
		entry.front = await image(entry.front);
		entry.back = await image(entry.back);
	}
	return publication;
}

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
