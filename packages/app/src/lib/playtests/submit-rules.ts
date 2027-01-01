import { resolve } from '$app/paths';
import type { ProjectSession, ProjectSnapshot, PublicationCapture } from '$lib/collaboration';
import { del, get, set } from 'idb-keyval';
import type { Artwork } from './render-publication';
import {
	messages,
	slotKey,
	type ArtworkSlot,
	type PublicationErrorCode
} from './publication-contract';
import { registerPlaytestFeedbackImport } from './feedback';

type Pin = Omit<PublicationCapture, 'snapshot'>;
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
	code?: PublicationErrorCode;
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
	...Object.entries(messages),
	['build', 'Could not build game.ts. Check the rules and setup references in Code Flow.'],
	['image', 'Could not process the uploaded artwork. Check the card faces and background.'],
	['preflight', 'Game setup failed. Test the rules locally at each supported player count.']
]);

class PublicationError extends Error {
	constructor(
		readonly code: PublicationErrorCode,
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
		const code: PublicationErrorCode | undefined = failure?.code;
		if (response.status === 401) throw new Error('Sign in before publishing rules.');
		throw new PublicationError(code ?? 'invalid_request', messages.invalid_request);
	}
	return response.json();
}

export function artworkForm(pin: Pin, artwork: Artwork) {
	const form = new FormData();
	form.append('manifest', JSON.stringify({ ...pin, entries: artwork.entries }));
	for (const [part, blob] of artwork.parts) form.append(part, blob, `${part}.webp`);
	return form;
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

	async function discard() {
		password = undefined;
		snapshot = undefined;
		draft = undefined;
		await del(pending);
	}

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
				if (error instanceof PublicationError && error.code === 'reuse_expired') {
					await del(cache);
					await discard();
				}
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
				if (error instanceof PublicationError && error.code === 'artwork_expired') {
					job.artworkId = undefined;
					await set(pending, job);
					throw error;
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
		discard,
		async run(update: (stage: Progress) => void, name?: string, secret?: string) {
			if (!draft || secret) password = secret || undefined;
			if (!draft) {
				if (!name) throw new Error('Start a new playtest.');
				update('Syncing');
				const { snapshot: captured, ...pin } = await session.capturePublication();
				snapshot = captured;
				draft = { pin, name, protected: !!password, key: crypto.randomUUID() };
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
					if (status.code === 'reuse_expired') await del(cache);
					await this.discard();
					throw new PublicationError(
						status.code ?? 'invalid',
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
				const stage = ({ queued: 'Queued', building: 'Building', checking: 'Checking' } as const)[
					status.state
				];
				if (!stage) throw new Error('Could not read the publication status.');
				update(stage);
				await new Promise((resolve) => setTimeout(resolve, 1500));
			}
		}
	};
}
