import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo';
import { SubductionBackend } from '@automerge/automerge-repo-subduction';
import {
	archivePublication,
	isGameMetadataDocument,
	GAME_METADATA_MEMBER_ID,
	projectNamespace,
	publicationDigest,
	publicationLimits,
	PublicationTooLarge,
	resolvePublication,
	selectPin,
	SyncPending,
	type ProjectHistoryDocument
} from '@digitable/project';
import { durableStorage } from './durable.js';
import type { ExportInput, ExportResult } from './export.js';

async function attempt(input: ExportInput) {
	const { filename, projectId, historyUrl, checkpointId, expectedDigest } = input;
	if (projectNamespace(historyUrl) !== projectId) throw new Error('Invalid project history.');
	if (!existsSync(filename)) throw new SyncPending('history');
	const { storage, exceeded } = durableStorage(filename);
	// No network adapters, no live relay handles or in-memory pending writes.
	const repo = new Repo({ backend: new SubductionBackend({ storage }) });
	async function find<T>(url: AutomergeUrl) {
		return repo.find<T>(url).catch((error) => {
			if (exceeded()) throw new PublicationTooLarge();
			if (repo.query(url).state().status === 'unavailable') throw new SyncPending(url);
			throw error;
		});
	}
	try {
		const history = await find<ProjectHistoryDocument>(historyUrl);
		const pin = selectPin(projectId, historyUrl, history.doc()!, checkpointId);
		if (publicationDigest(pin) !== expectedDigest) throw new Error('Checkpoint changed.');
		const source = await resolvePublication(pin, find);
		const metadata = source.documents.get(GAME_METADATA_MEMBER_ID);
		if (!isGameMetadataDocument(metadata)) throw new Error('Invalid game metadata.');
		const files = archivePublication(source, (bytes) => Buffer.from(bytes).toString('base64'));
		const body = JSON.stringify({ pin, projectName: metadata.name, files });
		if (Buffer.byteLength(body) > publicationLimits.wire) throw new PublicationTooLarge();
		return body;
	} finally {
		await repo.shutdown();
	}
}

async function run(input: ExportInput): Promise<ExportResult> {
	const deadline = Date.now() + 1500;
	for (let retry = 0; ; retry++) {
		try {
			return { status: 200, body: await attempt(input) };
		} catch (error) {
			if (error instanceof PublicationTooLarge) return { status: 413 };
			if (!(error instanceof SyncPending)) return { status: 422 };
			if (retry >= 3 || Date.now() >= deadline)
				return {
					status: 409,
					body: JSON.stringify({ code: 'sync_pending', missing: error.message })
				};
			await delay(200 * (retry + 1));
		}
	}
}

parentPort!.postMessage(await run(workerData));
