import type { FsChanges, FsDir } from '$lib/components/file-browser/adapters/adapter';
import { createProjectLoader } from './project-loader';
import { createProjectAssets } from './project-assets';
import { reconcileProjectProjection } from './project-projection';
import type { ProjectDependencies, RequiredDocuments } from './dependencies';
import {
	createRequiredDocuments,
	type RequiredDocumentRegistry,
	type DocumentError
} from './required-documents.svelte';
import { includesFsPath, pollDirectory } from '$lib/components/file-browser/adapters/watch';
import {
	Repo,
	decodeHeads,
	stringifyAutomergeUrl,
	type AutomergeUrl,
	type Doc,
	type DocHandle,
	type NetworkAdapterInterface,
	type UrlHeads
} from '@automerge/automerge-repo';
import { hasHeads } from '@automerge/automerge';
import { BroadcastChannelNetworkAdapter } from '@automerge/automerge-repo-network-broadcastchannel';
import { createProjectPresence, type ProjectPresence } from './project-presence';
import {
	createProjectSvgInteractions,
	type ProjectSvgInteractions
} from './project-svg-interactions';
import { defineErrors, extractErrorMessage, type InferErrors } from 'wellcrafted/error';
import { tryAsync, type Result } from 'wellcrafted/result';
import {
	createProjectGraph,
	createProjectMemberHandle,
	isProjectMemberDocument,
	projectIndex,
	sameHeads,
	resolveProjectGraph,
	resolveProjectGraphAtCheckpoint,
	type ProjectGraph
} from './project-graph';
import {
	AUTOMERGE_STORAGE_DIR,
	PENDING_BOOTSTRAP_FILE,
	readPendingBootstrap,
	readPendingJoin,
	readProjectConfig,
	removePendingBootstrap,
	removePendingJoin,
	writePendingBootstrap,
	writePendingJoin,
	writeProjectConfig,
	type ProjectConfig,
	type ProjectProjection
} from './project-config';
import { reconcileProjectFiles, type ReconciliationStatus } from './reconciler';
import { encodeText, hashBytes, readFile, snapshotFile } from './filesystem';
import { coalesceProjectSaves, FsDirStorageAdapter } from './storage-adapter';
import { withProjectLock } from './project-lock';
import {
	GAME_METADATA_MEMBER_ID,
	isProjectHistoryDocument,
	type GameMetadataDocument,
	type ProjectBranchId,
	type ProjectCheckpoint,
	type ProjectCheckpointId,
	type ProjectHistoryDocument,
	type ProjectDocument,
	type ProjectInputPath,
	type ProjectMemberDocument,
	type ProjectMemberDocumentFor,
	type ProjectMemberKind,
	type ProjectMemberPathFor
} from './model';
import type { ProjectMergePlan, ProjectMergeResolution } from './project-merge';
import {
	classifyProjectFile,
	projectComponentId,
	projectMemberId,
	projectFileSource,
	scanProjectFiles,
	walkKnownFiles,
	type ProjectFileSource
} from './project-files';
import {
	checkoutProjectBranch,
	commitProjectMerge,
	createProjectHistory,
	deleteProjectBranch,
	forkProjectCheckpoint,
	prepareProjectMerge,
	recordProjectCheckpoint,
	renameProjectBranch,
	resolveBranchGraph
} from './project-history';
import {
	applyProjectMemberBytes,
	projectMemberCodec,
	seedProjectMember
} from './project-member-codec';

const CollaborationError = defineErrors({
	ProjectOpenFailed: ({ project, cause }: { project: string; cause: unknown }) => ({
		message: `Could not open Automerge project "${project}": ${extractErrorMessage(cause)}`,
		project,
		cause
	}),
	SynchronizationFailed: ({ project, cause }: { project: string; cause: unknown }) => ({
		message: `Could not synchronize Automerge project "${project}": ${extractErrorMessage(cause)}`,
		project,
		cause
	}),
	ProjectCloseFailed: ({ project, cause }: { project: string; cause: unknown }) => ({
		message: `Could not close Automerge project "${project}": ${extractErrorMessage(cause)}`,
		project,
		cause
	})
});
export type CollaborationError = InferErrors<typeof CollaborationError>;

export type ProjectMemberRef<K extends ProjectMemberKind> = {
	id: string;
	kind: K;
	path: ProjectMemberPathFor<K>;
	componentId?: string;
	handle: DocHandle<ProjectMemberDocumentFor<K>>;
};

export type ProjectSnapshotMember<K extends ProjectMemberKind> = {
	id: string;
	kind: K;
	path: ProjectMemberPathFor<K>;
	componentId?: string;
	heads: UrlHeads;
	document: Doc<ProjectMemberDocumentFor<K>>;
};

export type ProjectSnapshot = {
	rootUrl: AutomergeUrl;
	rootHeads: UrlHeads;
	components: ReadonlyArray<{ id: string; name: string }>;
	member<K extends ProjectMemberKind>(
		kind: K,
		path: ProjectMemberPathFor<K>
	): ProjectSnapshotMember<K> | undefined;
	members<K extends ProjectMemberKind>(kind: K): ProjectSnapshotMember<K>[];
};

export type ProjectInputData = string | Blob | ArrayBuffer | ArrayBufferView;
export type ProjectInput = { path: ProjectInputPath; data: ProjectInputData };

export type ProjectSession = {
	name: string;
	rootUrl: AutomergeUrl;
	historyUrl: AutomergeUrl;
	branchId: ProjectBranchId;
	readOnly: boolean;
	canEditStructure: boolean;
	require<D extends ProjectDependencies>(dependencies: D): Promise<RequiredDocuments<D>>;
	documents: RequiredDocumentRegistry;
	assets: ReturnType<typeof createProjectAssets>;
	restoreFile(error: DocumentError): Promise<Result<void, CollaborationError>>;
	releasePage(): void;
	components(): ReadonlyArray<{ id: string; name: string }>;
	member<K extends ProjectMemberKind>(
		kind: K,
		path: ProjectMemberPathFor<K>
	): ProjectMemberRef<K> | undefined;
	members<K extends ProjectMemberKind>(kind: K): ProjectMemberRef<K>[];
	subscribeInventory(listener: () => void): () => void;
	snapshot(): Promise<Result<ProjectSnapshot, CollaborationError>>;
	put(
		input: ProjectInput | ProjectInput[],
		options?: { message?: string }
	): Promise<Result<void, CollaborationError>>;
	remove(
		path: ProjectInputPath | ProjectInputPath[],
		options?: { message?: string }
	): Promise<Result<void, CollaborationError>>;
	metadataHandle: DocHandle<GameMetadataDocument>;
	presence: ProjectPresence;
	svgInteractions: ProjectSvgInteractions;
	getHistory(): ProjectHistoryDocument;
	subscribeHistory(listener: (history: ProjectHistoryDocument) => void): () => void;
	createCheckpoint(message?: string): Promise<Result<ProjectCheckpointId, CollaborationError>>;
	forkFromCheckpoint(
		checkpointId: ProjectCheckpointId,
		name: string
	): Promise<Result<ProjectBranchId, CollaborationError>>;
	checkoutBranch(branchId: ProjectBranchId): Promise<Result<void, CollaborationError>>;
	renameBranch(branchId: ProjectBranchId, name: string): Promise<Result<void, CollaborationError>>;
	deleteBranch(branchId: ProjectBranchId): Promise<Result<void, CollaborationError>>;
	prepareMergeToParent(): Promise<Result<ProjectMergePlan, CollaborationError>>;
	commitMergeToParent(
		planId: string,
		resolutions: ProjectMergeResolution[]
	): Promise<Result<ProjectCheckpointId, CollaborationError>>;
	renameComponent(oldName: string, newName: string): Promise<Result<void, CollaborationError>>;
	deleteComponent(name: string): Promise<Result<void, CollaborationError>>;
	sync(): Promise<Result<void, CollaborationError>>;
	close(): Promise<Result<void, CollaborationError>>;
};

export type OpenProjectSessionOptions = {
	network?: NetworkAdapterInterface[];
	joinHistoryUrl?: AutomergeUrl;
	onStatus?: (status: ReconciliationStatus) => void;
	onBackground?: (status: { state: 'loading' | 'idle' | 'error'; message?: string }) => void;
	initial?: ProjectInput[];
	saveDebounceMs?: number;
	checkpointId?: ProjectCheckpointId;
	onBranchCheckout?: (branchId: ProjectBranchId) => void;
};

function createMemberReader(
	repo: Repo,
	current: () => ProjectGraph,
	checkpoint?: ProjectCheckpoint
) {
	const pending = new Map<AutomergeUrl, Promise<DocHandle<ProjectMemberDocument>>>();
	return async (id: string, url: AutomergeUrl) => {
		const retained = current().memberHandles.get(id);
		// Checkpoint handles include fixed heads in .url. The graph stores the base URL.
		if (retained && stringifyAutomergeUrl(retained.documentId) === url) return retained;
		let source = pending.get(url);
		if (!source) {
			source = repo.find<ProjectMemberDocument>(url).finally(() => pending.delete(url));
			pending.set(url, source);
		}
		if (!checkpoint) return source;
		const version = checkpoint.members[id];
		if (!version || version.url !== url) throw new Error(`Checkpoint is missing member ${id}.`);
		return (await source).view(version.heads);
	};
}

function documentRegistry(current: () => ProjectGraph, readOnly: boolean) {
	function find(path: string) {
		const kind = classifyProjectFile(path)?.kind;
		return kind ? graphMember(current(), kind, path as ProjectInputPath) : undefined;
	}
	return createRequiredDocuments({
		find,
		members: () =>
			Array.from(current().memberHandles.keys()).flatMap((id) => {
				const ref = find(current().project.members[id].path);
				return ref ? [ref] : [];
			}),
		readOnly
	});
}

function graphMember<K extends ProjectMemberKind>(
	graph: ProjectGraph,
	kind: K,
	path: ProjectMemberPathFor<K>
): ProjectMemberRef<K> | undefined {
	const id = projectIndex(graph.project).get(path);
	if (!id) return undefined;
	const entry = graph.project.members[id];
	if (entry.kind !== kind) return undefined;
	const handle = graph.memberHandles.get(id);
	if (
		!handle ||
		stringifyAutomergeUrl(handle.documentId) !== entry.url ||
		!projectMemberCodec(kind).isDocument(handle.doc())
	)
		return undefined;
	return {
		id,
		kind,
		path,
		...(entry.componentId ? { componentId: entry.componentId } : {}),
		handle: handle as DocHandle<ProjectMemberDocumentFor<K>>
	};
}

function graphMembers<K extends ProjectMemberKind>(
	graph: ProjectGraph,
	kind: K
): ProjectMemberRef<K>[] {
	return Object.values(graph.project.members)
		.filter((member) => member.kind === kind)
		.flatMap((member) => {
			const ref = graphMember(graph, kind, member.path as ProjectMemberPathFor<K>);
			return ref ? [ref] : [];
		});
}

function snapshotGraph(graph: ProjectGraph): ProjectSnapshot {
	const rootHeads = [...graph.projectHandle.heads()] as UrlHeads;
	// No await during capture: each doc() is already immutable, including pinned views.
	const root = graph.projectHandle.doc();
	if (!root) throw new Error('The Automerge project root is unavailable.');
	const members = Object.entries(root.members).map(([id, member]) => {
		const source = graph.memberHandles.get(id);
		if (!source || stringifyAutomergeUrl(source.documentId) !== member.url)
			throw new Error(`Automerge project member ${member.path} is unavailable.`);
		const heads = [...source.heads()] as UrlHeads;
		const document = source.doc();
		if (!document || !projectMemberCodec(member.kind).isDocument(document)) {
			throw new Error(`Automerge project member ${member.path} has an unsupported format.`);
		}
		return {
			id,
			kind: member.kind,
			path: member.path,
			...(member.componentId ? { componentId: member.componentId } : {}),
			heads,
			document
		};
	});
	const byPath = new Map(members.map((member) => [member.path, member]));
	return {
		rootUrl: graph.projectHandle.url,
		rootHeads,
		components: Object.entries(root.components).map(([id, component]) => ({
			id,
			name: component.name
		})),
		member(kind, path) {
			const member = byPath.get(path);
			return (member?.kind === kind ? member : undefined) as
				| ProjectSnapshotMember<typeof kind>
				| undefined;
		},
		members(kind) {
			return members.filter((member) => member.kind === kind) as ProjectSnapshotMember<
				typeof kind
			>[];
		}
	};
}

async function inputBytes(data: ProjectInputData): Promise<Uint8Array> {
	if (typeof data === 'string') return encodeText(data);
	if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

/** Creates authoritative documents first; the normal reconciler materializes their files. */
export async function createProject(
	project: FsDir,
	inputs: ProjectInput[]
): Promise<Result<void, CollaborationError>> {
	const initial = inputs.some((input) => input.path === 'rules.md')
		? inputs
		: [...inputs, { path: 'rules.md' as const, data: '' }];
	const opened = await openProjectSession(project, { initial, saveDebounceMs: 0 });
	if (opened.error) return opened;
	return opened.data.close();
}

export async function openProjectSession(
	project: FsDir,
	options: OpenProjectSessionOptions = {}
): Promise<Result<ProjectSession, CollaborationError>> {
	let repo: Repo | undefined;
	let stopWatching: (() => void) | undefined;
	const opened = await tryAsync({
		try: async () => {
			const storage = await project.ensureDir(AUTOMERGE_STORAGE_DIR);
			if (storage.error) throw new Error(storage.error.message, { cause: storage.error });
			const storageEntries = await storage.data.list();
			if (storageEntries.error) {
				throw new Error(storageEntries.error.message, { cause: storageEntries.error });
			}
			const hadStoredData = storageEntries.data.length > 0;
			const pendingPaths = new Set<string>();
			// A watch event invalidates the disk baseline, not the live document.
			const ready = new Map<string, { url: string; revision: number }>();
			const revisions = new Map<string, number>();
			let revision = 0;
			let unknownRevision = 0;
			function fileRevision(path: string): number {
				let latest = unknownRevision;
				const parts = path.split('/');
				for (let index = 1; index <= parts.length; index++)
					latest = Math.max(latest, revisions.get(parts.slice(0, index).join('/')) ?? 0);
				return latest;
			}
			let rescan = hadStoredData;
			let wake: (() => void) | undefined;
			const changed = (paths: FsChanges) => {
				revision += 1;
				if (paths === null) {
					rescan = true;
					unknownRevision = revision;
				}
				for (const path of paths ?? []) {
					if (path.split('/').some((part) => part.startsWith('.'))) continue;
					if (
						classifyProjectFile(path) ||
						['components', 'assets', 'feedback', 'setup'].some(
							(root) => path === root || path.startsWith(`${root}/`)
						)
					) {
						pendingPaths.add(path);
						revisions.set(path, revision);
					}
				}
				if (rescan || pendingPaths.size) wake?.();
			};
			if (!options.checkpointId) {
				const observation = { ignore: ['.automerge', 'tts-export'] };
				if (project.watch) {
					const watched = await project.watch(changed, observation);
					if (watched.error) throw new Error(watched.error.message);
					stopWatching = watched.data;
				} else {
					stopWatching = await pollDirectory(project, changed, observation);
				}
			}
			const projectRepo = new Repo({
				storage: new FsDirStorageAdapter(storage.data, project.name),
				network: options.network ?? [new BroadcastChannelNetworkAdapter()],
				saveDebounceRate: options.saveDebounceMs
			});
			repo = projectRepo;
			coalesceProjectSaves(projectRepo);

			let imported: ProjectGraph | undefined;
			const restored = await withProjectLock(`bootstrap:${project.name}`, () =>
				restoreOrCreateProject(
					project,
					projectRepo,
					hadStoredData,
					options.joinHistoryUrl,
					options.initial,
					(graph) => {
						imported = graph;
					},
					(path) => {
						pendingPaths.add(path);
					}
				)
			);
			const historyHandle = await projectRepo.find<ProjectHistoryDocument>(restored.historyUrl);
			if (!isProjectHistoryDocument(historyHandle.doc())) {
				throw new Error('The Automerge project history document is invalid.');
			}
			const lockId = restored.historyUrl;
			if (options.checkpointId) {
				const branchId = historyHandle.doc()!.checkedOutBranchId;
				const checkpoint = historyHandle.doc()?.checkpoints[options.checkpointId];
				if (!checkpoint || checkpoint.branchId !== branchId) {
					throw new Error('The selected checkpoint does not belong to the checked-out branch.');
				}
				const checkpointGraph = await resolveProjectGraphAtCheckpoint(
					projectRepo,
					checkpoint,
					true
				);
				return createHistoricalProjectSession({
					project,
					repo: projectRepo,
					historyHandle,
					branchId,
					graph: checkpointGraph,
					options
				});
			}
			const activeBranch = await resolveBranchGraph(projectRepo, historyHandle, undefined, true);
			const branchId = activeBranch.branchId;
			const rootHandle = activeBranch.graph.projectHandle;
			// A branch checkout replaces the working tree. Finish that transaction before publishing
			// the new session, so background materialization cannot overwrite a subsequent external edit.
			const checkingOut = restored.branchId !== branchId || restored.rootUrl !== rootHandle.url;
			const branchConfig: ProjectConfig = {
				...restored,
				version: 3,
				branchId,
				rootUrl: rootHandle.url
			};
			const { repaired, createdRules } = await withProjectLock(lockId, async () => {
				const latestConfig = await readProjectConfig(project);
				if (
					latestConfig?.branchId === branchId &&
					latestConfig.rootUrl === rootHandle.url &&
					latestConfig.rootHeads
				) {
					await waitForRootHeads(rootHandle, latestConfig.rootHeads);
				}
				const retained =
					imported?.projectHandle.url === rootHandle.url ? imported : activeBranch.graph;
				let graph = await resolveProjectGraph(
					projectRepo,
					rootHandle,
					checkingOut ? undefined : retained.memberHandles
				);
				const ensured = await ensureRulesDocument(
					project,
					projectRepo,
					graph,
					latestConfig?.branchId === branchId ? latestConfig : branchConfig
				);
				graph = ensured.graph;
				const repaired = await reconcileProjectProjection(
					project,
					projectRepo,
					graph,
					ensured.config.branchId === branchId ? ensured.config : branchConfig
				);
				return { repaired, createdRules: ensured.createdRules };
			});
			let graph = repaired.graph;
			const find = createMemberReader(projectRepo, () => graph);
			const assets = createProjectAssets(
				() => graph.projectHandle.doc()!,
				find,
				async (path) => {
					if (needsInspection(path)) await request(path, true);
				}
			);
			let closed = false;
			let closePromise: Promise<Result<void, CollaborationError>> | undefined;
			let checkpointTimer: ReturnType<typeof setTimeout> | undefined;
			let checkpointPromise: Promise<void> | undefined;
			let checkpointDirty = false;
			let checkpointPaused = false;
			const inventoryListeners = new Set<() => void>();
			const checkpointListeners = new Map<DocHandle<unknown>, () => void>();
			function replaceCheckpointListeners(): void {
				const handles = new Set<DocHandle<unknown>>(graph.memberHandles.values());
				for (const [handle, listener] of checkpointListeners) {
					if (handles.has(handle)) continue;
					handle.off('change', listener);
					checkpointListeners.delete(handle);
				}
				for (const [id, handle] of graph.memberHandles) {
					if (checkpointListeners.has(handle)) continue;
					const listener = () => {
						void materialize([id]);
						scheduleCheckpoint();
					};
					checkpointListeners.set(handle, listener);
					handle.on('change', listener);
				}
			}
			function scheduleCheckpoint(): void {
				if (closed || historyHandle.doc()?.checkedOutBranchId !== branchId) return;
				if (checkpointPaused || checkpointPromise) {
					checkpointDirty = true;
					return;
				}
				if (checkpointTimer) clearTimeout(checkpointTimer);
				checkpointTimer = setTimeout(() => {
					checkpointTimer = undefined;
					void recordCheckpoint().catch((cause) => {
						options.onStatus?.({
							state: 'error',
							scope: 'checkpoint',
							path: '.automerge/history',
							message: cause instanceof Error ? cause.message : String(cause)
						});
					});
				}, 750);
			}
			function recordCheckpoint(): Promise<void> {
				if (closed || historyHandle.doc()?.checkedOutBranchId !== branchId)
					return Promise.resolve();
				if (checkpointPromise) {
					checkpointDirty = true;
					return checkpointPromise;
				}
				checkpointDirty = false;
				checkpointPromise = (async () => {
					await synchronize();
					await recordProjectCheckpoint(projectRepo, historyHandle, branchId, graph);
				})().finally(() => {
					checkpointPromise = undefined;
					if (checkpointDirty) scheduleCheckpoint();
				});
				return checkpointPromise;
			}
			const documents = documentRegistry(() => graph, false);
			let writing = 0;
			async function reportFile(path: string, cause?: unknown) {
				if (!cause) {
					const recovering = documents.errors.length > 0;
					documents.report(path, null);
					if (recovering && !writing && !documents.errors.length)
						options.onStatus?.({ state: 'idle' });
					return;
				}
				ready.delete(path);
				const snapshot = await tryAsync({
					try: () => snapshotFile(project, path),
					catch: (cause) =>
						CollaborationError.SynchronizationFailed({ project: project.name, cause })
				});
				documents.report(path, {
					path,
					message: cause instanceof Error ? cause.message : String(cause),
					hash: snapshot.error ? undefined : (snapshot.data?.hash ?? null)
				});
			}
			async function currentConfig() {
				const latest = await readProjectConfig(project);
				if (
					!latest ||
					latest.branchId !== branchId ||
					latest.historyUrl !== lockId ||
					latest.rootUrl !== graph.projectHandle.url ||
					historyHandle.doc()?.checkedOutBranchId !== branchId
				)
					throw new Error('The checked-out project branch changed.');
				await waitForRootHeads(graph.projectHandle, latest.rootHeads);
				return latest;
			}
			function version(root: ProjectDocument, path: string) {
				const id = projectIndex(root).get(path);
				return id ? root.members[id].url : 'absent';
			}
			function needsInspection(path: string) {
				const entry = ready.get(path);
				return (
					!entry ||
					entry.revision < fileRevision(path) ||
					entry.url !== version(graph.projectHandle.doc()!, path)
				);
			}
			// Only cold or externally invalidated paths need discovery. A local
			// projection already has its handle, and checks disk just before writing.
			async function loadFiles(paths: string[]) {
				const started = revision;
				const observed = graph.projectHandle.doc()!;
				const inspect = paths.filter(needsInspection);
				const mutable = new Set(
					inspect.filter((path) => {
						const id = projectIndex(observed).get(path);
						return id && projectMemberCodec(observed.members[id].kind).mutable;
					})
				);
				const loaded = new Map<string, DocHandle<ProjectMemberDocument>>();
				const [scanned] = await Promise.all([
					scanProjectFiles(project, inspect, mutable),
					...inspect.map(async (path) => {
						const id = projectIndex(observed).get(path);
						if (!id) return;
						const { url } = observed.members[id];
						if (graph.memberHandles.get(id)?.url !== url) loaded.set(id, await find(id, url));
					})
				]);
				await withProjectLock(lockId, async () => {
					let config = await currentConfig();
					const previous = graph;
					if (graph.project !== graph.projectHandle.doc())
						graph = await resolveProjectGraph(
							projectRepo,
							graph.projectHandle,
							graph.memberHandles
						);
					for (const [id, handle] of loaded) {
						const member = graph.project.members[id];
						if (member?.url !== handle.url) continue;
						if (!isProjectMemberDocument(member.kind, handle.doc()))
							throw new Error(`Automerge project member ${member.path} has an unsupported format.`);
						graph.memberHandles.set(id, handle);
					}
					if (
						inspect.length ||
						previous !== graph ||
						!sameHeads(config.rootHeads, graph.projectHandle.heads())
					) {
						const refreshed = await refreshProjectInventory(
							project,
							projectRepo,
							graph,
							config,
							scanned,
							observed
						);
						graph = refreshed.graph;
						config = refreshed.config;
						if (refreshed.retryPaths.length) changed(refreshed.retryPaths);
						if (loaded.size || previous !== graph) replaceCheckpointListeners();
					}
					await reconcileProjectFiles(
						project,
						projectRepo,
						graph,
						config,
						paths,
						changed,
						reportFile
					);
				});
				for (const path of paths) {
					const id = projectIndex(graph.project).get(path);
					if (
						started >= fileRevision(path) &&
						!documents.errors.some((error) => error.path === path) &&
						(!id || graph.memberHandles.get(id)?.url === graph.project.members[id].url)
					)
						ready.set(path, { url: version(graph.project, path), revision: started });
				}
				if (rescan || pendingPaths.size) requestRefresh();
			}
			const loader = createProjectLoader(loadFiles);
			async function request(path: string, priority = false, dirty = false) {
				try {
					await loader.request(path, priority, dirty);
				} catch (cause) {
					await reportFile(path, cause);
					throw cause;
				}
			}
			async function materialize(ids: Iterable<string>) {
				const paths = Array.from(ids, (id) => graph.project.members[id]?.path).filter(Boolean);
				if (!paths.length || closed) return;
				if (writing++ === 0) options.onStatus?.({ state: 'syncing' });
				await Promise.allSettled(paths.map((path) => request(path, true, true)));
				if (--writing) return;
				const error = documents.errors[0];
				options.onStatus?.(
					error
						? {
								state: 'error',
								scope: 'member',
								memberId: projectIndex(graph.project).get(error.path) ?? '',
								path: error.path,
								message: error.message
							}
						: { state: 'idle' }
				);
			}
			let refreshPromise: Promise<void> | undefined;
			let refreshPriority = false;
			let backgroundStarted = false;
			let refreshTimer: ReturnType<typeof setTimeout> | undefined;
			function refresh(priority = false): Promise<void> {
				refreshPriority ||= priority;
				if (priority) loader.promote();
				if (refreshTimer) clearTimeout(refreshTimer);
				refreshTimer = undefined;
				if (refreshPromise) return refreshPromise;
				refreshPromise = (async () => {
					do {
						const full = rescan;
						rescan = false;
						const paths = [...pendingPaths];
						pendingPaths.clear();
						const known = projectIndex(graph.projectHandle.doc()!);
						const expanded = new Set(
							full ? [...known.keys(), ...(await walkKnownFiles(project))] : []
						);
						for (const path of paths) {
							if (expanded.has(path)) continue;
							// Watchers report directories too. Any path under assets/ is
							// syntactically valid, so discover the kind of new entries first.
							const kind = classifyProjectFile(path)?.kind;
							if (known.has(path) || (kind && kind !== 'asset')) {
								expanded.add(path);
								continue;
							}
							if (full) continue;
							for (const file of await walkKnownFiles(project, path)) expanded.add(file);
							for (const file of known.keys()) if (includesFsPath([path], file)) expanded.add(file);
						}
						const results = await Promise.allSettled(
							[...expanded]
								.filter(needsInspection)
								.map((path) => request(path, refreshPriority, true))
						);
						const failed = results.find((result) => result.status === 'rejected');
						if (failed?.status === 'rejected') throw failed.reason;
					} while (rescan || pendingPaths.size);
				})().finally(() => {
					refreshPromise = undefined;
					refreshPriority = false;
					if (rescan || pendingPaths.size) requestRefresh();
				});
				return refreshPromise;
			}
			function requestRefresh(): void {
				if (
					!backgroundStarted ||
					closed ||
					!wake ||
					refreshTimer ||
					refreshPromise ||
					(!rescan && !pendingPaths.size)
				)
					return;
				refreshTimer = setTimeout(() => {
					refreshTimer = undefined;
					options.onBackground?.({ state: 'loading' });
					void refresh().then(
						() => {
							if (!closed) options.onBackground?.({ state: 'idle' });
						},
						(cause) => {
							const nextBranchId = historyHandle.doc()?.checkedOutBranchId;
							if (nextBranchId && nextBranchId !== branchId) {
								options.onBranchCheckout?.(nextBranchId);
								return;
							}
							options.onBackground?.({
								state: 'error',
								message: cause instanceof Error ? cause.message : String(cause)
							});
						}
					);
				}, 50);
			}
			if (checkingOut) {
				await materialize(repaired.reconcileMemberIds);
				if (documents.errors.length) throw new Error(documents.errors[0].message);
			} else if (createdRules) {
				// Finish creating the local default before publishing the workspace.
				// An open OPFS writable stream prevents another tab deleting the folder.
				await materialize([createdRules]);
			}
			for (const [id, member] of Object.entries(graph.project.members))
				if (!graph.memberHandles.has(id) || repaired.config.projections[id]?.materializeOnly)
					pendingPaths.add(member.path);
			for (const id of repaired.reconcileMemberIds)
				pendingPaths.add(graph.project.members[id].path);
			let previousRoot = graph.project;
			const rootListener = () => {
				scheduleCheckpoint();
				for (const listener of inventoryListeners) listener();
				const current = graph.projectHandle.doc()!;
				let assetsChanged = false;
				const paths = new Set([
					...projectIndex(previousRoot).keys(),
					...projectIndex(current).keys()
				]);
				for (const path of paths) {
					const id = projectIndex(current).get(path);
					if (
						id === projectIndex(previousRoot).get(path) &&
						version(current, path) === version(previousRoot, path)
					)
						continue;
					if (path.startsWith('assets/')) assetsChanged = true;
					if (
						id &&
						graph.memberHandles.get(id)?.url === current.members[id].url &&
						previousRoot.members[id]?.url !== current.members[id].url
					)
						continue;
					ready.delete(path);
					pendingPaths.add(path);
				}
				previousRoot = current;
				if (assetsChanged) assets.invalidate();
				requestRefresh();
			};
			graph.projectHandle.on('change', rootListener);
			wake = requestRefresh;
			requestRefresh();
			const presence = createProjectPresence(graph.projectHandle);
			const svgInteractions = createProjectSvgInteractions(graph.projectHandle);
			let localBranchChange = false;
			let branchOperationPromise: Promise<void> | undefined;
			const mergePlans = new Map<string, ProjectMergePlan>();
			const historyListener = () => {
				if (localBranchChange) return;
				const nextBranchId = historyHandle.doc()?.checkedOutBranchId;
				if (nextBranchId && nextBranchId !== branchId) options.onBranchCheckout?.(nextBranchId);
			};
			historyHandle.on('change', historyListener);

			replaceCheckpointListeners();
			async function synchronize(priority = false): Promise<void> {
				if (priority) for (const error of documents.errors) pendingPaths.add(error.path);
				do {
					await refresh(priority);
					await loader.drain();
					if (documents.errors.length) throw new Error(documents.errors[0].message);
				} while (rescan || pendingPaths.size);
			}
			const collections = new Map<string, Promise<string[]>>();
			async function collectionPaths(scope: string) {
				// The watcher owns subsequent additions/removals. A cold collection
				// also needs files created offline, even if discovery hasn't run yet.
				const pending = collections.get(scope) ?? walkKnownFiles(project, scope);
				collections.set(scope, pending);
				const paths = await pending.catch((cause) => {
					collections.delete(scope);
					throw cause;
				});
				return [
					...paths,
					...Array.from(projectIndex(graph.projectHandle.doc()!).keys()).filter((path) =>
						includesFsPath([scope], path)
					)
				];
			}
			async function requireDocuments<D extends ProjectDependencies>(
				dependencies: D
			): Promise<RequiredDocuments<D>> {
				if (closed || closePromise) throw new Error('The project session is closing.');
				const snapshots: Record<string, ProjectSnapshot> = {};
				await Promise.all(
					Object.entries(dependencies).map(async ([key, dependency]) => {
						if (dependency.type === 'snapshot') {
							const synchronized = await tryAsync({
								try: () => synchronize(true),
								catch: (cause) =>
									CollaborationError.SynchronizationFailed({ project: project.name, cause })
							});
							if (synchronized.error && !documents.errors.length) throw synchronized.error;
							if (documents.errors.length) return;
							graph = await resolveProjectGraph(projectRepo, graph.projectHandle);
							snapshots[key] = snapshotGraph(graph);
							return;
						}
						const paths =
							dependency.type === 'member'
								? [dependency.path]
								: await collectionPaths(dependency.scope);
						await Promise.allSettled(
							[...new Set(paths)]
								.filter(
									(path) =>
										dependency.type === 'member' ||
										classifyProjectFile(path)?.kind === dependency.kind
								)
								.map(async (path) => {
									while (true) {
										if (ready.get(path)?.url === version(graph.projectHandle.doc()!, path)) return;
										await request(path, true);
										if (documents.errors.some((error) => error.path === path)) return;
									}
								})
						);
					})
				).finally(() => {
					// Let the first view establish readiness before spending I/O on unrelated members.
					backgroundStarted = true;
					requestRefresh();
				});
				return documents.resolve(dependencies, snapshots);
			}
			async function explicitCheckpointOperation<T>(operation: () => Promise<T>): Promise<T> {
				checkpointPaused = true;
				if (checkpointTimer) {
					clearTimeout(checkpointTimer);
					checkpointTimer = undefined;
				}
				try {
					await checkpointPromise;
					if (checkpointTimer) {
						clearTimeout(checkpointTimer);
						checkpointTimer = undefined;
					}
					checkpointDirty = false;
					return await operation();
				} finally {
					checkpointPaused = false;
					if (checkpointDirty) scheduleCheckpoint();
				}
			}
			async function recordExplicitCheckpoint(message: string): Promise<ProjectCheckpointId> {
				let checkpointId: ProjectCheckpointId;
				do {
					checkpointDirty = false;
					await synchronize();
					checkpointId = await recordProjectCheckpoint(
						projectRepo,
						historyHandle,
						branchId,
						graph,
						message
					);
				} while (checkpointDirty);
				return checkpointId;
			}
			function branchOperation<T>(operation: () => Promise<T>): Promise<T> {
				localBranchChange = true;
				const promise = (async () => {
					try {
						const result = await operation();
						const nextBranchId = historyHandle.doc()?.checkedOutBranchId;
						if (nextBranchId && nextBranchId !== branchId) options.onBranchCheckout?.(nextBranchId);
						return result;
					} finally {
						localBranchChange = false;
					}
				})();
				const completion = promise.then(
					() => undefined,
					() => undefined
				);
				branchOperationPromise = completion;
				void completion.then(() => {
					if (branchOperationPromise === completion) branchOperationPromise = undefined;
				});
				return promise;
			}
			async function putInputs(
				input: ProjectInput | ProjectInput[],
				message = 'Update project files'
			): Promise<void> {
				const inputs = Array.isArray(input) ? input : [input];
				const observed = graph.projectHandle.doc()!;
				const paths = new Set<string>();
				const prepared = await Promise.all(
					inputs.map(async (item) => {
						if (paths.has(item.path)) throw new Error(`Duplicate project input path ${item.path}.`);
						paths.add(item.path);
						const classification = classifyProjectFile(item.path);
						if (!classification) throw new Error(`Unsupported project input path ${item.path}.`);
						const bytes = await inputBytes(item.data);
						const hash = await hashBytes(bytes);
						return {
							path: item.path,
							classification,
							bytes,
							hash,
							seed: seedProjectMember(classification.kind, bytes, {
								hash,
								allowMissingIds: true
							})
						};
					})
				);
				const changedIds = new Set<string>();
				// Check new destinations together. Only occupied paths require an
				// import before editing; new files have no previous disk baseline.
				const before = projectIndex(observed);
				const destinations = await scanProjectFiles(
					project,
					[...paths].filter((path) => !before.has(path))
				);
				const occupied = new Set(destinations.files.map((file) => file.path));
				await Promise.all(
					[...paths]
						.filter((path) => before.has(path) || occupied.has(path))
						.map((path) => request(path, true))
				);
				const rejected = documents.errors.find((error) => paths.has(error.path));
				if (rejected) throw new Error(rejected.message);
				await withProjectLock(lockId, async () => {
					const config = await currentConfig();
					if (graph.project !== graph.projectHandle.doc())
						graph = await resolveProjectGraph(
							projectRepo,
							graph.projectHandle,
							graph.memberHandles
						);
					const current = projectIndex(graph.project);
					const observedComponents = new Map(
						Object.entries(observed.components).map(([id, component]) => [component.name, id])
					);
					for (const item of prepared) {
						const previous = before.get(item.path);
						const name = item.classification.componentName;
						const component = name && observedComponents.get(name);
						if (
							(!previous && !occupied.has(item.path) && current.has(item.path)) ||
							(previous &&
								(current.get(item.path) !== previous ||
									graph.project.members[previous].url !== observed.members[previous].url)) ||
							(component && graph.project.components[component]?.name !== name)
						) {
							throw new Error(
								`${item.path} was removed or replaced while saving. Reopen the deck before editing it.`
							);
						}
					}

					const components =
						observed === graph.project
							? observedComponents
							: new Map(
									Object.entries(graph.project.components).map(([id, component]) => [
										component.name,
										id
									])
								);
					const createdComponents = new Map<string, string>();
					const additions = new Map<string, ProjectDocument['members'][string]>();
					const replacements = new Map<string, { url: AutomergeUrl; hash: string }>();
					const handles = new Map(graph.memberHandles);

					for (const item of prepared) {
						const existing = current.get(item.path);
						if (existing) {
							if (graph.project.members[existing].kind !== item.classification.kind) {
								throw new Error(`Project member ${item.path} has an incompatible kind.`);
							}
							if (item.classification.kind !== 'asset') {
								const handle = graph.memberHandles.get(existing);
								if (!handle) throw new Error(`Project member ${item.path} is unavailable.`);
								applyProjectMemberBytes(
									item.classification.kind,
									handle,
									item.bytes,
									{ hash: item.hash, allowMissingIds: true },
									message
								);
								changedIds.add(existing);
								continue;
							}
						}

						const id =
							existing ??
							(item.classification.kind === 'game-metadata'
								? GAME_METADATA_MEMBER_ID
								: projectMemberId());
						if (id === GAME_METADATA_MEMBER_ID && graph.project.members[id]) {
							throw new Error('The project already has game metadata.');
						}
						const handle = projectRepo.create<ProjectMemberDocument>(item.seed.document);
						handles.set(id, handle);
						changedIds.add(id);
						if (existing) {
							replacements.set(id, { url: handle.url, hash: item.hash });
							continue;
						}
						if (item.seed.initialize) {
							handle.change((document) => item.seed.initialize!(document), { message });
						}
						const componentName = item.classification.componentName;
						let componentId = componentName ? components.get(componentName) : undefined;
						if (componentName && !componentId) {
							componentId = createdComponents.get(componentName);
							if (!componentId) {
								componentId = projectComponentId();
								createdComponents.set(componentName, componentId);
							}
						}
						additions.set(id, {
							kind: item.classification.kind,
							path: item.path,
							url: handle.url,
							...(item.classification.kind === 'asset' ? { hash: item.hash } : {}),
							...(componentId ? { componentId } : {})
						});
					}

					await projectRepo.flush(Array.from(changedIds, (id) => handles.get(id)!.documentId));
					if (!additions.size && !replacements.size) return;
					if (graph.project !== graph.projectHandle.doc())
						throw new Error('Project membership changed while saving. Please retry.');
					graph.memberHandles = handles;
					graph.projectHandle.change(
						(root) => {
							for (const [name, id] of createdComponents) root.components[id] = { name };
							for (const [id, member] of additions) root.members[id] = member;
							for (const [id, replacement] of replacements) {
								root.members[id].url = replacement.url;
								root.members[id].hash = replacement.hash;
							}
						},
						{ message }
					);
					await projectRepo.flush([graph.projectHandle.documentId]);
					graph = await resolveProjectGraph(projectRepo, graph.projectHandle, graph.memberHandles);
					const created = new Map<string, ProjectProjection>();
					for (const [id, { path, url }] of additions) {
						created.set(id, {
							path,
							url,
							heads: handles.get(id)!.heads(),
							hash: null,
							materializeOnly: true
						});
					}
					const repaired = await reconcileProjectProjection(
						project,
						projectRepo,
						graph,
						config,
						created
					);
					graph = repaired.graph;
					replaceCheckpointListeners();
					// Publish locally created handles immediately. The working copy is a
					// projection; navigation must not wait for its journals and writes.
					for (const id of changedIds) {
						const member = graph.project.members[id];
						if (!member || !paths.has(member.path)) continue;
						ready.set(member.path, { url: member.url, revision });
						pendingPaths.delete(member.path);
						documents.report(member.path, null);
					}
				});
				void materialize(changedIds);
			}
			async function removeInputs(
				path: ProjectInputPath | ProjectInputPath[],
				message = 'Remove project files'
			): Promise<void> {
				const paths = new Set(Array.isArray(path) ? path : [path]);
				if (paths.has('game.json')) throw new Error('Project metadata cannot be removed.');
				await changeStructure((observed) => {
					const ids = Object.entries(observed.members)
						.filter(([, member]) => paths.has(member.path as ProjectInputPath))
						.map(([id]) => id);
					if (!ids.length) return;
					graph.projectHandle.change(
						(root) => {
							for (const id of ids) {
								if (
									root.members[id]?.url === observed.members[id].url &&
									root.members[id]?.path === observed.members[id].path
								)
									delete root.members[id];
							}
							const usedComponents = new Set(
								Object.values(root.members).flatMap((member) =>
									member.componentId ? [member.componentId] : []
								)
							);
							for (const id of Object.keys(root.components)) {
								if (!usedComponents.has(id)) delete root.components[id];
							}
						},
						{ message }
					);
				});
			}
			async function changeStructure(
				operation: (observed: ProjectDocument) => void,
				renameFrom?: string
			): Promise<void> {
				const observed = graph.projectHandle.doc()!;
				// Removal needs only the durable projection. A move also needs the
				// moved documents to write their new paths, never the entire repo.
				const moved = new Map<string, DocHandle<ProjectMemberDocument>>();
				if (renameFrom) {
					await Promise.all(
						Object.entries(observed.members).map(async ([id, member]) => {
							if (
								member.componentId &&
								observed.components[member.componentId]?.name === renameFrom
							)
								moved.set(id, await find(id, member.url));
						})
					);
				}
				const affected = await withProjectLock(lockId, async () => {
					const latestConfig = await currentConfig();
					if (moved.size || graph.project !== graph.projectHandle.doc())
						graph = await resolveProjectGraph(
							projectRepo,
							graph.projectHandle,
							new Map([...graph.memberHandles, ...moved])
						);
					if (
						renameFrom &&
						Object.entries(graph.project.members).some(
							([id, member]) =>
								member.componentId &&
								graph.project.components[member.componentId]?.name === renameFrom &&
								moved.get(id)?.url !== member.url
						)
					)
						throw new Error('The deck changed while it was being renamed. Try again.');
					operation(observed);
					await projectRepo.flush([graph.projectHandle.documentId]);
					const repaired = await reconcileProjectProjection(
						project,
						projectRepo,
						graph,
						latestConfig
					);
					graph = repaired.graph;
					replaceCheckpointListeners();
					return repaired.reconcileMemberIds.filter((id) => moved.has(id));
				});
				await materialize(affected);
				const error = documents.errors.find(({ path }) =>
					moved.has(projectIndex(graph.project).get(path) ?? '')
				);
				if (error) throw new Error(error.message);
			}
			return {
				name: project.name,
				rootUrl: graph.projectHandle.url,
				historyUrl: restored.historyUrl,
				branchId,
				readOnly: false,
				canEditStructure: true,
				require: requireDocuments,
				documents,
				assets,
				restoreFile: (error: DocumentError) =>
					tryAsync({
						try: async () => {
							if (error.hash === undefined)
								throw new Error('The rejected file could not be read. Retry before restoring it.');
							const restore = { path: error.path, hash: error.hash };
							await withProjectLock(lockId, async () => {
								await reconcileProjectFiles(
									project,
									projectRepo,
									graph,
									await currentConfig(),
									[error.path],
									changed,
									reportFile,
									restore
								);
							});
							ready.delete(error.path);
							await request(error.path, true);
						},
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				releasePage: () => {
					refreshPriority = false;
					loader.demote();
				},
				components: () =>
					Object.entries(graph.projectHandle.doc()!.components).map(([id, component]) => ({
						id,
						name: component.name
					})),
				member: <K extends ProjectMemberKind>(kind: K, path: ProjectMemberPathFor<K>) =>
					graphMember(graph, kind, path),
				members: <K extends ProjectMemberKind>(kind: K) => graphMembers(graph, kind),
				subscribeInventory: (listener: () => void) => {
					inventoryListeners.add(listener);
					listener();
					return () => inventoryListeners.delete(listener);
				},
				snapshot: () =>
					tryAsync({
						try: async () => {
							await synchronize(true);
							graph = await resolveProjectGraph(projectRepo, graph.projectHandle);
							return snapshotGraph(graph);
						},
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				put: (input: ProjectInput | ProjectInput[], putOptions?: { message?: string }) =>
					tryAsync({
						try: () => putInputs(input, putOptions?.message),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				remove: (
					path: ProjectInputPath | ProjectInputPath[],
					removeOptions?: { message?: string }
				) =>
					tryAsync({
						try: () => removeInputs(path, removeOptions?.message),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				metadataHandle: graph.metadataHandle,
				presence,
				svgInteractions,
				getHistory: () => historyHandle.doc()!,
				subscribeHistory: (listener: (history: ProjectHistoryDocument) => void) => {
					const notify = () => {
						const history = historyHandle.doc();
						if (history) listener(history);
					};
					historyHandle.on('change', notify);
					notify();
					return () => historyHandle.off('change', notify);
				},
				createCheckpoint: (message = 'Checkpoint') =>
					tryAsync({
						try: () => explicitCheckpointOperation(() => recordExplicitCheckpoint(message)),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				forkFromCheckpoint: (checkpointId: ProjectCheckpointId, name: string) =>
					tryAsync({
						try: () =>
							branchOperation(async () => {
								return explicitCheckpointOperation(async () => {
									await synchronize();
									return forkProjectCheckpoint(projectRepo, historyHandle, checkpointId, name);
								});
							}),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				checkoutBranch: (nextBranchId: ProjectBranchId) =>
					tryAsync({
						try: () =>
							branchOperation(async () => {
								await explicitCheckpointOperation(async () => {
									await recordExplicitCheckpoint('Before branch switch');
									checkoutProjectBranch(historyHandle, nextBranchId);
									await projectRepo.flush([historyHandle.documentId]);
								});
							}),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				renameBranch: (targetBranchId: ProjectBranchId, name: string) =>
					tryAsync({
						try: async () => {
							renameProjectBranch(historyHandle, targetBranchId, name);
							await projectRepo.flush([historyHandle.documentId]);
						},
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				deleteBranch: (targetBranchId: ProjectBranchId) =>
					tryAsync({
						try: () =>
							branchOperation(async () => {
								deleteProjectBranch(historyHandle, targetBranchId);
								await projectRepo.flush([historyHandle.documentId]);
							}),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				prepareMergeToParent: () =>
					tryAsync({
						try: () =>
							explicitCheckpointOperation(async () => {
								await synchronize();
								const plan = await prepareProjectMerge(projectRepo, historyHandle, branchId);
								mergePlans.clear();
								mergePlans.set(plan.id, plan);
								return plan;
							}),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				commitMergeToParent: (planId: string, resolutions: ProjectMergeResolution[]) =>
					tryAsync({
						try: () =>
							branchOperation(() =>
								explicitCheckpointOperation(async () => {
									const plan = mergePlans.get(planId);
									if (!plan) throw new Error('The merge preview is stale. Review the merge again.');
									const result = await withProjectLock(lockId, async () => {
										const checkpointId = await commitProjectMerge(
											projectRepo,
											historyHandle,
											plan,
											resolutions
										);
										return checkpointId;
									});
									mergePlans.delete(planId);
									return result;
								})
							),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				renameComponent: (oldName: string, newName: string) =>
					tryAsync({
						try: () =>
							changeStructure((observed) => {
								const document = graph.project;
								const component = Object.entries(observed.components).find(
									([, value]) => value.name === oldName
								);
								if (!component || document.components[component[0]]?.name !== oldName)
									throw new Error(`Component "${oldName}" was removed or renamed.`);
								if (Object.values(document.components).some((value) => value.name === newName)) {
									throw new Error(`Component "${newName}" already exists.`);
								}
								const source = `components/${oldName}`;
								const target = `components/${newName}`;
								graph.projectHandle.change(
									(root) => {
										root.components[component[0]].name = newName;
										for (const member of Object.values(root.members)) {
											if (member.componentId !== component[0]) continue;
											member.path = `${target}/${member.path.slice(source.length + 1)}`;
										}
									},
									{ message: `Rename component ${oldName} to ${newName}` }
								);
							}, oldName),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				deleteComponent: (name: string) =>
					tryAsync({
						try: () =>
							changeStructure((observed) => {
								const document = graph.project;
								const component = Object.entries(observed.components).find(
									([, value]) => value.name === name
								);
								if (!component || document.components[component[0]]?.name !== name)
									throw new Error(`Component "${name}" was removed or renamed.`);
								graph.projectHandle.change(
									(root) => {
										for (const [id, member] of Object.entries(root.members)) {
											if (member.componentId === component[0]) delete root.members[id];
										}
										delete root.components[component[0]];
									},
									{ message: `Delete component ${name}` }
								);
							}),
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				sync: () =>
					tryAsync({
						try: synchronize,
						catch: (cause) =>
							CollaborationError.SynchronizationFailed({ project: project.name, cause })
					}),
				close: async () => {
					if (closePromise) return closePromise;
					if (closed) return { data: undefined, error: null };
					stopWatching?.();
					wake = undefined;
					if (refreshTimer) clearTimeout(refreshTimer);
					checkpointPaused = true;
					if (checkpointTimer) {
						clearTimeout(checkpointTimer);
						checkpointTimer = undefined;
					}
					async function finish(operation: () => Promise<unknown>) {
						const result = await tryAsync({
							try: operation,
							catch: (cause) =>
								CollaborationError.ProjectCloseFailed({ project: project.name, cause })
						});
						if (!result.error) return true;
						const cause = result.error.cause;
						const message = cause instanceof Error ? cause.message : String(cause);
						if (documents.errors.some((error) => error.message === message)) return false;
						throw result.error;
					}
					closePromise = tryAsync({
						try: async () => {
							await branchOperationPromise;
							await finish(async () => checkpointPromise);
							presence.close();
							svgInteractions.close();
							if (historyHandle.doc()?.checkedOutBranchId !== branchId) {
								await loader.close();
								await projectRepo.shutdown();
								return;
							}
							do {
								checkpointDirty = false;
								if (!(await finish(synchronize))) break;
								await recordProjectCheckpoint(projectRepo, historyHandle, branchId, graph);
							} while (checkpointDirty);
							await loader.close();
							// A rejected external file must not prevent leaving the project. Persist
							// accepted documents without replacing that file or checkpointing it.
							await projectRepo.flush([
								historyHandle.documentId,
								graph.projectHandle.documentId,
								...Array.from(graph.memberHandles.values(), (handle) => handle.documentId)
							]);
							await projectRepo.shutdown();
						},
						catch: (cause) =>
							CollaborationError.ProjectCloseFailed({ project: project.name, cause })
					});
					const closedSession = await closePromise;
					documents.destroy();
					assets.destroy();
					closed = true;
					presence.close();
					svgInteractions.close();
					for (const [handle, listener] of checkpointListeners) handle.off('change', listener);
					checkpointListeners.clear();
					inventoryListeners.clear();
					historyHandle.off('change', historyListener);
					graph.projectHandle.off('change', rootListener);
					if (closedSession.error) {
						await loader.close();
						await projectRepo.shutdown().catch(() => undefined);
					}
					return closedSession;
				}
			};
		},
		catch: (cause) => CollaborationError.ProjectOpenFailed({ project: project.name, cause })
	});
	if (opened.error) stopWatching?.();

	if (opened.error && repo) await repo.shutdown().catch(() => undefined);
	return opened;
}

function createHistoricalProjectSession({
	project,
	repo,
	historyHandle,
	branchId,
	graph,
	options
}: {
	project: FsDir;
	repo: Repo;
	historyHandle: DocHandle<ProjectHistoryDocument>;
	branchId: ProjectBranchId;
	graph: ProjectGraph;
	options: OpenProjectSessionOptions;
}): ProjectSession {
	const presence = createProjectPresence(graph.projectHandle);
	const svgInteractions = createProjectSvgInteractions(graph.projectHandle);
	const checkpoint = historyHandle.doc()!.checkpoints[options.checkpointId!];
	const find = createMemberReader(repo, () => graph, checkpoint);
	const assets = createProjectAssets(() => graph.project, find);
	const documents = documentRegistry(() => graph, true);
	const loader = createProjectLoader(
		async (ids) =>
			Promise.all(
				ids.map(async (id) => {
					const member = graph.project.members[id];
					const handle = await find(id, member.url);
					if (!isProjectMemberDocument(member.kind, handle.doc()))
						throw new Error(`Checkpoint member ${member.path} is unavailable.`);
					graph.memberHandles.set(id, handle);
					documents.report(member.path, null);
				})
			).then(() => undefined),
		(id) => graph.project.members[id].path
	);
	async function loadMembers(ids: string[], priority = false): Promise<void> {
		await Promise.all(
			ids.filter((id) => !graph.memberHandles.has(id)).map((id) => loader.request(id, priority))
		);
	}
	const background = setTimeout(() => {
		options.onBackground?.({ state: 'loading' });
		void loadMembers(Object.keys(graph.project.members)).then(
			() => {
				if (!closed) options.onBackground?.({ state: 'idle' });
			},
			(cause) => {
				if (!closed)
					options.onBackground?.({
						state: 'error',
						message: cause instanceof Error ? cause.message : String(cause)
					});
			}
		);
	}, 50);
	let closed = false;
	let localBranchChange = false;
	const historyListener = () => {
		if (localBranchChange) return;
		const nextBranchId = historyHandle.doc()?.checkedOutBranchId;
		if (nextBranchId && nextBranchId !== branchId) options.onBranchCheckout?.(nextBranchId);
	};
	historyHandle.on('change', historyListener);
	const branchOperation = async <T>(operation: () => Promise<T>): Promise<T> => {
		localBranchChange = true;
		try {
			const result = await operation();
			const nextBranchId = historyHandle.doc()?.checkedOutBranchId;
			if (nextBranchId && nextBranchId !== branchId) options.onBranchCheckout?.(nextBranchId);
			return result;
		} finally {
			localBranchChange = false;
		}
	};
	const readOnly = <T>(): Promise<Result<T, CollaborationError>> =>
		tryAsync({
			try: async () => {
				throw new Error('Historical project checkpoints are read-only.');
			},
			catch: (cause) => CollaborationError.SynchronizationFailed({ project: project.name, cause })
		}) as Promise<Result<T, CollaborationError>>;
	return {
		name: project.name,
		rootUrl: graph.projectHandle.url,
		historyUrl: historyHandle.url,
		branchId,
		readOnly: true,
		canEditStructure: false,
		documents,
		assets,
		restoreFile: () => readOnly<void>(),
		releasePage: loader.demote,
		components: () =>
			Object.entries(graph.project.components).map(([id, component]) => ({
				id,
				name: component.name
			})),
		require: async <D extends ProjectDependencies>(
			dependencies: D
		): Promise<RequiredDocuments<D>> => {
			if (closed) throw new Error('The project session is closed.');
			const snapshots: Record<string, ProjectSnapshot> = {};
			await Promise.all(
				Object.entries(dependencies).map(async ([key, dependency]) => {
					if (dependency.type === 'snapshot') {
						await loadMembers(Object.keys(graph.project.members), true);
						snapshots[key] = snapshotGraph(graph);
						return;
					}
					const index = projectIndex(graph.project);
					if (dependency.type === 'member') {
						const id = index.get(dependency.path);
						if (id) await loadMembers([id], true);
						documents.report(dependency.path, null);
						return;
					}
					await loadMembers(
						[...index.values()].filter((id) => {
							const member = graph.project.members[id];
							return (
								member.kind === dependency.kind && includesFsPath([dependency.scope], member.path)
							);
						}),
						true
					);
				})
			);
			return documents.resolve(dependencies, snapshots);
		},
		member: <K extends ProjectMemberKind>(kind: K, path: ProjectMemberPathFor<K>) =>
			graphMember(graph, kind, path),
		members: <K extends ProjectMemberKind>(kind: K) => graphMembers(graph, kind),
		subscribeInventory: (listener: () => void) => {
			listener();
			return () => undefined;
		},
		snapshot: () =>
			tryAsync({
				try: async () => {
					await loadMembers(Object.keys(graph.project.members), true);
					return snapshotGraph(graph);
				},
				catch: (cause) => CollaborationError.SynchronizationFailed({ project: project.name, cause })
			}),
		put: () => readOnly<void>(),
		remove: () => readOnly<void>(),
		metadataHandle: graph.metadataHandle,
		presence,
		svgInteractions,
		getHistory: () => historyHandle.doc()!,
		subscribeHistory: (listener) => {
			const notify = () => listener(historyHandle.doc()!);
			historyHandle.on('change', notify);
			notify();
			return () => historyHandle.off('change', notify);
		},
		createCheckpoint: () => readOnly<ProjectCheckpointId>(),
		forkFromCheckpoint: (checkpointId, name) =>
			tryAsync({
				try: () =>
					branchOperation(() => forkProjectCheckpoint(repo, historyHandle, checkpointId, name)),
				catch: (cause) => CollaborationError.SynchronizationFailed({ project: project.name, cause })
			}),
		checkoutBranch: (nextBranchId) =>
			tryAsync({
				try: () =>
					branchOperation(async () => {
						checkoutProjectBranch(historyHandle, nextBranchId);
						await repo.flush([historyHandle.documentId]);
					}),
				catch: (cause) => CollaborationError.SynchronizationFailed({ project: project.name, cause })
			}),
		renameBranch: (targetBranchId, name) =>
			tryAsync({
				try: async () => {
					renameProjectBranch(historyHandle, targetBranchId, name);
					await repo.flush([historyHandle.documentId]);
				},
				catch: (cause) => CollaborationError.SynchronizationFailed({ project: project.name, cause })
			}),
		deleteBranch: () => readOnly<void>(),
		prepareMergeToParent: () => readOnly<ProjectMergePlan>(),
		commitMergeToParent: () => readOnly<ProjectCheckpointId>(),
		renameComponent: () => readOnly<void>(),
		deleteComponent: () => readOnly<void>(),
		sync: () => tryAsync({ try: async () => undefined, catch: () => undefined as never }),
		close: async () => {
			if (closed) return { data: undefined, error: null };
			closed = true;
			clearTimeout(background);
			documents.destroy();
			assets.destroy();
			await loader.close();
			historyHandle.off('change', historyListener);
			presence.close();
			svgInteractions.close();
			return tryAsync({
				try: () => repo.shutdown(),
				catch: (cause) => CollaborationError.ProjectCloseFailed({ project: project.name, cause })
			});
		}
	};
}

async function restoreOrCreateProject(
	project: FsDir,
	repo: Repo,
	hadStoredData: boolean,
	joinHistoryUrl?: AutomergeUrl,
	initial?: ProjectInput[],
	onCreate?: (graph: ProjectGraph) => void,
	onInvalid?: (path: string, cause: unknown) => void
): Promise<ProjectConfig> {
	const [existing, pending, pendingJoin] = await Promise.all([
		readProjectConfig(project),
		readPendingBootstrap(project),
		readPendingJoin(project)
	]);
	if (initial && (existing || hadStoredData))
		throw new Error('Project already has Automerge documents.');
	if (existing) {
		if (joinHistoryUrl && existing.historyUrl !== joinHistoryUrl) {
			throw new Error('The selected folder already belongs to a different Automerge project.');
		}
		if (pending?.config?.rootUrl === existing.rootUrl) await removePendingBootstrap(project);
		if (pendingJoin?.historyUrl === existing.historyUrl) await removePendingJoin(project);
		return existing;
	}
	if (pendingJoin?.config) {
		if (joinHistoryUrl && pendingJoin.historyUrl !== joinHistoryUrl) {
			throw new Error('The selected folder has an unfinished join for a different project.');
		}
		await writeProjectConfig(project, pendingJoin.config);
		await removePendingJoin(project);
		return pendingJoin.config;
	}
	const sharedHistoryUrl = joinHistoryUrl ?? pendingJoin?.historyUrl;
	if (sharedHistoryUrl) {
		if (pending)
			throw new Error('The selected folder contains an unfinished local project bootstrap.');
		return joinSharedProject(project, repo, sharedHistoryUrl, pendingJoin, onCreate);
	}
	if (pending?.config) {
		await writeProjectConfig(project, pending.config);
		await removePendingBootstrap(project);
		return pending.config;
	}
	if (!pending && hadStoredData) {
		throw new Error(
			'Project contains Automerge storage but is missing .automerge/config.json; refusing to create a new project identity.'
		);
	}

	const sources = initial
		? {
				files: await Promise.all(
					initial.map(async (input) => projectFileSource(input.path, await inputBytes(input.data)))
				)
			}
		: await scanProjectFiles(project, pending ? Object.keys(pending.sources) : undefined);
	const sourceHashes = Object.fromEntries(
		sources.files.map(({ path, snapshot }) => [path, snapshot.hash])
	);
	if (pending && !sameSources(pending.sources, sourceHashes)) {
		throw new Error(`${PENDING_BOOTSTRAP_FILE} does not match the current project files.`);
	}
	if (!pending) await writePendingBootstrap(project, { version: 1, sources: sourceHashes });

	const graph = await createProjectGraph(repo, sources.files, initial ? undefined : onInvalid);
	onCreate?.(graph);
	const history = await createProjectHistory(repo, graph);
	const config = configFromGraph(
		graph,
		initial ? [] : sources.files.map(({ path, snapshot }) => ({ path, snapshot })),
		history.url,
		history.doc()!.checkedOutBranchId
	);
	await writePendingBootstrap(project, { version: 1, sources: sourceHashes, config });
	await writeProjectConfig(project, config);
	await removePendingBootstrap(project);
	return config;
}

async function joinSharedProject(
	project: FsDir,
	repo: Repo,
	historyUrl: AutomergeUrl,
	pending: Awaited<ReturnType<typeof readPendingJoin>>,
	onCreate?: (graph: ProjectGraph) => void
): Promise<ProjectConfig> {
	if (pending && pending.historyUrl !== historyUrl) {
		throw new Error('The selected folder has an unfinished join for a different project.');
	}
	if (!pending) await writePendingJoin(project, { version: 1, historyUrl });

	const controller = new AbortController();
	const timeout = setTimeout(
		() =>
			controller.abort(
				new Error('Could not find the shared project. Ask the owner to keep it open and try again.')
			),
		15_000
	);
	const historyHandle = await repo
		.find<ProjectHistoryDocument>(historyUrl, { signal: controller.signal })
		.finally(() => clearTimeout(timeout));
	if (!isProjectHistoryDocument(historyHandle.doc())) {
		throw new Error('The invitation does not point to a Digitable project history.');
	}

	let branchId: ProjectBranchId;
	let graph: ProjectGraph;
	while (true) {
		const currentBranchId = historyHandle.doc()?.checkedOutBranchId;
		if (!currentBranchId) throw new Error('The shared project has no checked-out branch.');
		const resolved = await resolveBranchGraph(repo, historyHandle, currentBranchId);
		if (historyHandle.doc()?.checkedOutBranchId !== currentBranchId) continue;
		branchId = resolved.branchId;
		graph = resolved.graph;
		break;
	}

	await repo.flush([
		historyHandle.documentId,
		graph.projectHandle.documentId,
		...Array.from(graph.memberHandles.values(), (handle) => handle.documentId)
	]);
	onCreate?.(graph);
	const config = configFromGraph(graph, [], historyUrl, branchId);
	await writePendingJoin(project, { version: 1, historyUrl, config });
	await writeProjectConfig(project, config);
	await removePendingJoin(project);
	return config;
}

function configFromGraph(
	graph: ProjectGraph,
	snapshots: Array<{ path: string; snapshot: { hash: string } }>,
	historyUrl: AutomergeUrl,
	branchId: ProjectBranchId
): ProjectConfig {
	const project = graph.project;
	const hashes = new Map(snapshots.map(({ path, snapshot }) => [path, snapshot.hash]));
	const projections = Object.fromEntries(
		Object.entries(project.members).map(([memberId, member]) => {
			const handle = memberHandle(graph, memberId);
			return [
				memberId,
				{
					path: member.path,
					url: member.url,
					...(member.componentId ? { componentId: member.componentId } : {}),
					heads: handle.heads(),
					hash: hashes.get(member.path) ?? null,
					...(hashes.has(member.path) ? {} : { materializeOnly: true })
				}
			];
		})
	);
	return {
		version: 3,
		historyUrl,
		branchId,
		rootUrl: graph.projectHandle.url,
		rootHeads: graph.projectHandle.heads(),
		projections
	};
}

async function ensureRulesDocument(
	project: FsDir,
	repo: Repo,
	graph: ProjectGraph,
	config: ProjectConfig
): Promise<{ graph: ProjectGraph; config: ProjectConfig; createdRules?: string }> {
	if (Object.values(graph.project.members).some((member) => member.kind === 'rules')) {
		return { graph, config };
	}
	const existing = await snapshotFile(project, 'rules.md');
	const source = await projectFileSource('rules.md', existing?.bytes ?? encodeText(''));
	const id = projectMemberId();
	const handle = createProjectMemberHandle(repo, source);
	await repo.flush([handle.documentId]);
	graph.projectHandle.change(
		(document) => {
			if (Object.values(document.members).some((member) => member.path === source.path)) return;
			document.members[id] = { kind: 'rules', path: source.path, url: handle.url };
		},
		{ message: 'Add rules.md to project' }
	);
	await repo.flush([graph.projectHandle.documentId]);
	const latest = await resolveProjectGraph(
		repo,
		graph.projectHandle,
		new Map([...graph.memberHandles, [id, handle]])
	);
	const member = latest.project.members[id];
	const memberHandle = latest.memberHandles.get(id);
	if (!member || !memberHandle) throw new Error('The rules document was not added to the project.');
	const nextConfig: ProjectConfig = {
		...config,
		rootHeads: latest.projectHandle.heads(),
		projections: {
			...config.projections,
			[id]: {
				path: member.path,
				url: member.url,
				heads: memberHandle.heads(),
				hash: existing?.hash ?? null,
				...(!existing ? { materializeOnly: true } : {})
			}
		}
	};
	await writeProjectConfig(project, nextConfig);
	return { graph: latest, config: nextConfig, createdRules: existing ? undefined : id };
}

function memberHandle(graph: ProjectGraph, memberId: string): DocHandle<ProjectMemberDocument> {
	const handle = graph.memberHandles.get(memberId);
	if (!handle) throw new Error(`Automerge project member ${memberId} has no document handle.`);
	return handle;
}

async function waitForRootHeads<T>(handle: DocHandle<T>, heads: UrlHeads): Promise<void> {
	if (sameHeads(handle.heads(), heads)) return;
	const expected = decodeHeads(heads);
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			handle.off('heads-changed', check);
			reject(new Error('Timed out waiting for the Automerge project root to synchronize.'));
		}, 10_000);
		const check = () => {
			const document = handle.doc();
			if (!document || !hasHeads(document, expected)) return;
			clearTimeout(timeout);
			handle.off('heads-changed', check);
			resolve();
		};
		handle.on('heads-changed', check);
		check();
	});
}

function sameSources(left: Record<string, string>, right: Record<string, string>): boolean {
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

async function refreshProjectInventory(
	project: FsDir,
	repo: Repo,
	graph: ProjectGraph,
	config: ProjectConfig,
	scanned: Awaited<ReturnType<typeof scanProjectFiles>>,
	observed: ProjectDocument
): Promise<{
	graph: ProjectGraph;
	config: ProjectConfig;
	reconcileMemberIds: string[];
	retryPaths: string[];
}> {
	// Retire old projections before discovery can mistake them for new files.
	const needsRepair =
		!sameHeads(config.rootHeads, graph.projectHandle.heads()) ||
		scanned.scope?.some((path) => {
			const id = projectIndex(graph.project).get(path);
			return (
				id &&
				graph.memberHandles.has(id) &&
				(config.projections[id]?.url !== graph.project.members[id].url ||
					config.projections[id]?.path !== path)
			);
		});
	const repaired = needsRepair
		? await reconcileProjectProjection(project, repo, graph, config)
		: { graph, config, reconcileMemberIds: [] };
	graph = repaired.graph;
	config = repaired.config;
	const root = graph.projectHandle;
	const current = graph.project;
	const memberByPath = projectIndex(current);
	const additions: Array<{
		id: string;
		source: ProjectFileSource;
		handle: DocHandle<ProjectMemberDocument>;
	}> = [];
	const replacements: Array<{
		id: string;
		source: ProjectFileSource;
		handle: DocHandle<ProjectMemberDocument>;
	}> = [];
	const deletions = new Set<string>();
	const retryPaths: string[] = [];

	for (const source of scanned.files) {
		const id = memberByPath.get(source.path);
		const existing = id && current.members[id];
		const previous = projectIndex(observed).get(source.path);
		const component = Object.entries(observed.components).find(
			([, value]) => value.name === source.componentName
		);
		if (
			(previous &&
				(id !== previous || current.members[id].url !== observed.members[previous].url)) ||
			(component && current.components[component[0]]?.name !== component[1].name)
		) {
			retryPaths.push(source.path);
			continue;
		}
		if (!id || !existing) {
			if ((await snapshotFile(project, source.path))?.hash !== source.snapshot.hash) {
				retryPaths.push(source.path);
				continue;
			}
			const id = source.kind === 'game-metadata' ? GAME_METADATA_MEMBER_ID : projectMemberId();
			additions.push({
				id,
				source,
				handle: createProjectMemberHandle(repo, source)
			});
			continue;
		}
		if (existing.kind !== 'asset' || source.kind !== 'asset') continue;
		const projection = config.projections[id];
		const rootChanged =
			!projection || projection.url !== existing.url || projection.path !== existing.path;
		if (rootChanged || projection.materializeOnly || source.snapshot.hash === projection.hash)
			continue;
		if ((await snapshotFile(project, source.path))?.hash !== source.snapshot.hash) {
			retryPaths.push(source.path);
			continue;
		}
		replacements.push({
			id,
			source,
			handle: createProjectMemberHandle(repo, source)
		});
	}

	for (const path of scanned.scope ?? memberByPath.keys()) {
		const id = memberByPath.get(path);
		if (!id) continue;
		const member = current.members[id];
		if (
			member.kind === 'game-metadata' ||
			member.kind === 'rules' ||
			scanned.present.has(member.path)
		)
			continue;
		const projection = config.projections[id];
		if (
			projection &&
			!projection.materializeOnly &&
			projection.path === member.path &&
			projection.url === member.url &&
			projection.hash !== null
		) {
			if (await readFile(project, member.path)) {
				retryPaths.push(member.path);
				continue;
			}
			deletions.add(id);
		}
	}

	if (!additions.length && !replacements.length && !deletions.size)
		return { ...repaired, retryPaths };
	await repo.flush([
		...additions.map(({ handle }) => handle.documentId),
		...replacements.map(({ handle }) => handle.documentId)
	]);
	// Network changes are not serialized by the browser's filesystem lock.
	// Discard this scan if its membership assumptions changed during I/O.
	if (root.doc() !== current) {
		return {
			...repaired,
			retryPaths: [
				...new Set([...(scanned.scope ?? []), ...scanned.files.map((source) => source.path)])
			]
		};
	}
	root.change(
		(document) => {
			const componentIds = new Map(
				Object.entries(document.components).map(([id, component]) => [component.name, id])
			);
			for (const name of additions.flatMap(({ source }) =>
				source.componentName ? [source.componentName] : []
			)) {
				if (componentIds.has(name)) continue;
				const id = projectComponentId();
				componentIds.set(name, id);
				document.components[id] = { name };
			}
			for (const id of deletions) {
				const expected = current.members[id];
				if (!expected || document.members[id]?.url !== expected.url) continue;
				delete document.members[id];
			}
			for (const replacement of replacements) {
				const member = document.members[replacement.id];
				if (!member || member.url !== current.members[replacement.id]?.url) continue;
				member.url = replacement.handle.url;
				member.hash = replacement.source.snapshot.hash;
			}
			for (const addition of additions) {
				if (
					Object.values(document.members).some((member) => member.path === addition.source.path)
				) {
					continue;
				}
				const componentId = addition.source.componentName
					? componentIds.get(addition.source.componentName)
					: undefined;
				document.members[addition.id] = {
					kind: addition.source.kind,
					path: addition.source.path,
					url: addition.handle.url,
					...(addition.source.kind === 'asset' ? { hash: addition.source.snapshot.hash } : {}),
					...(componentId ? { componentId } : {})
				};
			}
			for (const id of Object.keys(document.components)) {
				if (Object.values(document.members).some((member) => member.componentId === id)) continue;
				delete document.components[id];
			}
		},
		{ message: 'Reconcile project file inventory' }
	);
	await repo.flush([root.documentId]);

	const loaded = new Map(graph.memberHandles);
	for (const { id, handle } of [...additions, ...replacements]) loaded.set(id, handle);
	const latest = await resolveProjectGraph(repo, root, loaded);
	const imports = new Map<string, ProjectProjection>(
		[...additions, ...replacements].map(({ id, source, handle }) => [
			id,
			{
				path: source.path,
				url: handle.url,
				heads: handle.heads(),
				hash: source.snapshot.hash
			}
		])
	);
	const projected = await reconcileProjectProjection(project, repo, latest, config, imports);
	return {
		...projected,
		retryPaths
	};
}
