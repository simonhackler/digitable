import {
	Repo,
	parseAutomergeUrl,
	type AutomergeUrl,
	type DocHandle,
	type HandleOf,
	type UrlHeads
} from '@automerge/automerge-repo';
import { sedimentreeId } from '@automerge/automerge-repo/sedimentree';
import {
	SubductionBackend,
	syncRule,
	type SubductionExtensions
} from '@automerge/automerge-repo-subduction';
import { MessageChannelNetworkAdapter } from '@automerge/automerge-repo-subduction-network-messagechannel';
import { WebSocketNetworkAdapter } from '@automerge/automerge-repo-subduction-network-websocket';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import { readText, removeFile, writeFile } from './filesystem';
import { AUTOMERGE_DIR } from './project-config';
import { projectAccess } from './project-sharing';
import type { ProjectDocument, ProjectHistoryDocument } from './model';
import type { FsDirStorageAdapter } from './storage-adapter';

export type ProjectRepo = Repo<SubductionExtensions>;
export type ProjectNetwork = Awaited<ReturnType<typeof createProjectNetwork>>;
export type ProjectHandle<T> = HandleOf<ProjectRepo, T>;
const cloudFile = `${AUTOMERGE_DIR}/cloud`;
const claimFile = `${AUTOMERGE_DIR}/owner-key`;

// A root can arrive before its linked documents. Unlike find(), a v3 query
// keeps observing a temporarily unavailable document as peers catch up.
export async function loadProjectDocument<T>(repo: ProjectRepo, url: AutomergeUrl) {
	const query = repo.query<T>(url);
	const pending = Promise.withResolvers<ProjectHandle<T>>();
	const timeout = setTimeout(
		() => pending.reject(new Error(`Document ${url} is unavailable.`)),
		15_000
	);
	const unsubscribe = query.subscribe((state) => {
		if (state.status === 'ready') pending.resolve(state.handle);
		if (state.status === 'failed') pending.reject(state.error);
		if (state.status === 'deleted' || state.status === 'unloaded')
			pending.reject(new Error(`Document ${url} was ${state.status}.`));
	});
	return pending.promise.finally(() => {
		clearTimeout(timeout);
		unsubscribe();
	});
}

export async function createProjectNetwork(
	project: FsDir,
	storage: FsDirStorageAdapter,
	accountId: string | undefined,
	history?: AutomergeUrl,
	joining = false
) {
	// All IDs, including offline clones, belong to one 128-bit project namespace.
	let prefix: Uint8Array;
	if (history) {
		prefix = parseAutomergeUrl(history).binaryDocumentId.slice(0, 16);
	} else {
		// A leaked document URL must not let someone else register a local
		// project first. This proof stays outside the replicated documents.
		const key = crypto.getRandomValues(new Uint8Array(32));
		await writeFile(project, claimFile, bytesToHex(key));
		prefix = sha256(key).slice(0, 16);
	}
	const id = bytesToHex(prefix);
	const backend = new SubductionBackend({
		storage,
		mintDocumentId() {
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			bytes.set(prefix);
			return bytes;
		},
		syncPolicy: (document) => (document.startsWith(id) ? allowed : denied)
	});
	const repo = new Repo({ backend });
	let server: WebSocketNetworkAdapter | undefined;
	function backfill(handle: DocHandle<ProjectHistoryDocument>) {
		if (!server) return;
		const history = handle.doc()!;
		// Subduction announces open documents. After a cold start, also open
		// branch roots and files referenced only by historical checkpoints.
		const urls = new Set(Object.values(history.branches).map((branch) => branch.rootUrl));
		for (const checkpoint of Object.values(history.checkpoints)) {
			urls.add(checkpoint.rootUrl);
			for (const file of Object.values(checkpoint.members)) urls.add(file.url);
		}
		for (const url of urls) repo.query(url);
	}
	function connect() {
		if (server) return;
		const url = new URL('/app/sync', location.href);
		url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
		url.searchParams.set('project', id);
		server = new WebSocketNetworkAdapter(url);
		backend.addNetworkAdapter(server);
	}
	try {
		if (typeof SharedWorker !== 'undefined') {
			const worker = new SharedWorker(new URL('./project.worker.ts', import.meta.url), {
				type: 'module',
				name: `digitable-${id}-${accountId ?? 'local'}`
			});
			backend.addNetworkAdapter(new MessageChannelNetworkAdapter(worker.port));
		}
		if (accountId && history && (joining || (await readText(project, cloudFile)) === history))
			connect();
	} catch (error) {
		await repo.shutdown();
		throw error;
	}
	return {
		repo,
		async requirePublisher(historyUrl: AutomergeUrl) {
			if (!accountId || !server) throw new Error('Enable cloud sync before publishing.');
			if (!navigator.onLine) {
				// The local creator can prepare this exact revision for retry while
				// offline. Staging and export always require live owner authorization.
				const key = await readText(project, claimFile);
				if (key && bytesToHex(sha256(hexToBytes(key)).subarray(0, 16)) === id) return;
				throw new Error('Connect to verify project ownership.');
			}
			const access = await projectAccess({ action: 'status', historyUrl });
			if (access.role !== 'owner') throw new Error('Only the project owner can publish.');
		},
		async waitForRootHeads(root: ProjectHandle<ProjectDocument>, heads: UrlHeads) {
			if (root.hasHeads(heads)) return;
			// A reloaded tab can publish a new disk baseline before the relay
			// forwards its root. Request the missing changes, but don't wait on
			// every peer: only the local handle's heads prove we're caught up.
			const pending = Promise.withResolvers<void>();
			const check = () => {
				if (root.hasHeads(heads)) pending.resolve();
			};
			root.on('heads-changed', check);
			const timeout = setTimeout(
				() =>
					pending.reject(
						new Error('Timed out waiting for the Automerge project root to synchronize.')
					),
				10_000
			);
			const id = sedimentreeId(parseAutomergeUrl(root.url).binaryDocumentId);
			void backend.syncDocument(id).catch(() => undefined);
			return pending.promise.finally(() => {
				clearTimeout(timeout);
				root.off('heads-changed', check);
			});
		},
		backfill,
		rememberJoin: (historyUrl: AutomergeUrl) => writeFile(project, cloudFile, historyUrl),
		async setCloud(handle: DocHandle<ProjectHistoryDocument>, enabled: boolean) {
			if (!accountId) throw new Error('Sign in to sync this project.');
			const access = await projectAccess({
				action: enabled ? 'enable' : 'disable',
				historyUrl: handle.url,
				claim: enabled ? await readText(project, claimFile) : undefined
			});
			if (!enabled) {
				if (server) await backend.removeNetworkAdapter(server);
				server = undefined;
				await removeFile(project, cloudFile);
				return access;
			}
			await writeFile(project, cloudFile, handle.url);
			connect();
			backfill(handle);
			return access;
		}
	};
}

const allowed = syncRule({ access: true });
const denied = syncRule({ access: false });
