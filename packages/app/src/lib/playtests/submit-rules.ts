import { resolve } from '$app/paths';
import { capturePublication, type ProjectSession, type ProjectSnapshot } from '$lib/collaboration';
import { del, get, set } from 'idb-keyval';
import type { Artwork } from './render-publication';
import type { ArtworkSlot } from './rules-publication';
import { registerPlaytestFeedbackImport } from './feedback';

type Capture = Awaited<ReturnType<typeof capturePublication>>;
type Pin = Omit<Capture, 'snapshot'>;
type Draft = {
	pin: Pin;
	name: string;
	key: string;
	protected: boolean;
	artwork?: Artwork;
	artworkId?: string;
	submissionId?: string;
};
type Status = {
	state: 'queued' | 'building' | 'checking' | 'failed' | 'ready';
	stage?: string;
	code?: string;
	playtestId?: string;
	entries?: (ArtworkSlot & { digest: string })[];
};
export type Progress =
	| 'Syncing'
	| 'Preparing artwork'
	| 'Uploading artwork'
	| 'Queued'
	| 'Building'
	| 'Checking'
	| 'Ready';

const errors = new Map([
	['sync_pending', 'The checkpoint is still syncing. Retry this revision when connected.'],
	['invalid_artwork', 'Check the card faces and table background.'],
	['invalid_source', 'Check game.ts, the table setup and card fields in this checkpoint.'],
	['build', 'Could not build game.ts. Check the rules and setup references in Code Flow.'],
	['image', 'Could not process the uploaded artwork. Check the card faces and background.'],
	['preflight', 'Game setup failed. Test the rules locally at each supported player count.'],
	['forbidden', 'Check that you still have publishing access to the project.'],
	['timeout', 'Publishing timed out. Check the size of the artwork and the rules setup.'],
	[
		'limit',
		'Publishing exceeded a resource limit. Check the size of the artwork and the rules setup.'
	],
	['unavailable', 'Rules publishing is temporarily unavailable.'],
	['busy', 'The publishing service is busy. Please retry shortly.']
]);

class PublicationError extends Error {
	constructor(
		readonly code: string,
		fallback: string
	) {
		super(errors.get(code) ?? fallback);
	}
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
	const response = await fetch(url, {
		...init,
		mode: 'same-origin',
		cache: 'no-store',
		redirect: 'error'
	});
	if (!response.ok) {
		const failure = await response.json().catch(() => null);
		const code = failure?.code ?? failure?.message;
		if (response.status === 401) throw new Error('Sign in before publishing rules.');
		if (response.status === 403 && code === 'Artwork unavailable for this project.')
			throw new PublicationError(
				'reuse_expired',
				'Artwork reuse expired. Create a new playtest to refresh the images.'
			);
		if (response.status === 403)
			throw new Error('Enable cloud sync in Share project and check your publishing access.');
		if (response.status === 413) throw new Error('The publication exceeds the upload limit.');
		if (response.status === 429) throw new Error('Too many requests. Please retry shortly.');
		throw new PublicationError(code, `Could not publish this checkpoint (${response.status}).`);
	}
	return response.json();
}

export function artworkForm(pin: Pin, artwork: Artwork) {
	const form = new FormData();
	form.append('manifest', JSON.stringify({ ...pin, entries: artwork.entries }));
	for (const [part, blob] of artwork.parts) form.append(part, blob, `${part}.webp`);
	return form;
}

function slotKey({ cardId, side }: ArtworkSlot) {
	return JSON.stringify([cardId, side]);
}

// Keep retries bound to the same snapshot, upload and idempotency key. Only
// the server's normalized digests survive successful publication. Passwords
// and authoring snapshots never enter this store.
export function rulesPublisher(session: ProjectSession, userId: string) {
	const project = `rules:${userId}:${session.historyUrl}`;
	const pending = `${project}:${session.branchId}:pending`;
	const cache = `${project}:images`;
	let draft: Draft | undefined;
	let snapshot: ProjectSnapshot | undefined;
	let password: string | undefined;
	const controller = new AbortController();
	const signal = controller.signal;
	const progress = (job: Draft) => ({
		checkpointId: job.pin.checkpointId,
		accepted: !!job.submissionId,
		needsPassword: job.protected && !password && !job.submissionId
	});

	async function submit(job: Draft, update: (stage: Progress) => void) {
		if (!job.artwork) {
			update('Preparing artwork');
			const { renderPublication } = await import('./render-publication');
			const reuse = await get<Map<string, string>>(cache);
			job.artwork = await renderPublication(session.name, snapshot!, reuse ?? new Map(), signal);
			snapshot = undefined;
			await set(pending, job);
		}
		if (!job.artworkId) {
			update('Uploading artwork');
			const staged = await request<{ artworkId: string }>(resolve('/api/playtests/rules/artwork'), {
				method: 'POST',
				body: artworkForm(job.pin, job.artwork),
				signal
			}).catch(async (error) => {
				if (error instanceof PublicationError && error.code === 'reuse_expired') await del(cache);
				throw error;
			});
			job.artworkId = staged.artworkId;
			await set(pending, job);
		}
		update('Syncing');
		const body = JSON.stringify({ ...job.pin, artworkId: job.artworkId, password });
		for (let attempt = 0; ; attempt++) {
			try {
				const result = await request<{ submissionId: string }>(resolve('/api/playtests/rules'), {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.key },
					body,
					signal
				});
				if (!result.submissionId) throw new Error('Missing publication receipt.');
				job.submissionId = result.submissionId;
				password = undefined;
				job.artwork.parts.clear();
				await set(pending, job);
				return;
			} catch (error) {
				if (
					error instanceof PublicationError &&
					['Artwork expired.', 'Artwork missing or expired.'].includes(error.code)
				) {
					job.artworkId = undefined;
					await set(pending, job);
					throw new Error('The upload expired. Retry to re-upload this revision.');
				}
				if (!(error instanceof PublicationError) || error.code !== 'sync_pending' || attempt >= 4)
					throw error;
				await new Promise((resolve) => setTimeout(resolve, 750 * 2 ** attempt));
			}
		}
	}

	return {
		async resume() {
			draft = await get<Draft>(pending);
			return draft && progress(draft);
		},
		current: () => draft && progress(draft),
		stop: () => controller.abort(),
		async discard() {
			password = undefined;
			snapshot = undefined;
			draft = undefined;
			await del(pending);
		},
		async run(update: (stage: Progress) => void, name?: string, secret?: string) {
			if (!draft || secret) password = secret || undefined;
			if (!draft) {
				if (!name) throw new Error('Start a new playtest.');
				update('Syncing');
				const captured = await capturePublication(session.name);
				const { projectId, checkpointId, expectedDigest } = captured;
				snapshot = captured.snapshot;
				draft = {
					pin: { projectId, checkpointId, expectedDigest },
					name,
					protected: !!password,
					key: crypto.randomUUID()
				};
			}
			const job = draft;
			if (progress(job).needsPassword) throw new Error('Re-enter the playtest password to retry.');
			if (!job.submissionId) await submit(job, update);
			const url = resolve('/api/playtests/rules/[submissionId]', {
				submissionId: job.submissionId!
			});
			update('Queued');
			for (;;) {
				const status = await request<Status>(url, { signal });
				if (status.state === 'failed') {
					await this.discard();
					throw new PublicationError(
						status.code ?? '',
						errors.get(status.stage ?? '') ?? 'The publication failed. Check the rules and artwork.'
					);
				}
				if (status.state === 'ready') {
					if (!status.playtestId) throw new Error('Missing playtest invitation.');
					const registered = await registerPlaytestFeedbackImport(
						session,
						status.playtestId,
						job.name,
						job.pin.checkpointId
					);
					if (registered.error)
						throw new Error(
							'The playtest is ready. Retry to register the invitation and feedback.'
						);
					const digests = new Map(status.entries?.map((entry) => [slotKey(entry), entry.digest]));
					const keys = new Map<string, string>();
					for (const slot of job.artwork!.keys) {
						const digest = digests.get(slotKey(slot));
						if (digest) keys.set(slot.key, digest);
					}
					if (keys.size) await set(cache, keys);
					await this.discard();
					update('Ready');
					return;
				}
				if (status.state !== 'queued' && status.state !== 'building' && status.state !== 'checking')
					throw new Error('Could not read the publication status.');
				update(
					status.state === 'queued'
						? 'Queued'
						: status.state === 'building'
							? 'Building'
							: 'Checking'
				);
				await new Promise((resolve) => setTimeout(resolve, 1500));
			}
		}
	};
}
