import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import type { Repo } from '@automerge/automerge-repo';
import { encodeText, snapshotFile } from './filesystem';
import {
	GAME_METADATA_MEMBER_ID,
	isProjectHistoryDocument,
	type ProjectCheckpointId,
	type ProjectHistoryDocument
} from './model';
import { readProjectConfig, writeProjectConfig, type ProjectConfig } from './project-config';
import { projectFileSource, projectMemberId } from './project-files';
import {
	createProjectMemberHandle,
	resolveProjectGraph,
	resolveProjectGraphAtCheckpoint,
	waitForRootHeads,
	type ProjectGraph
} from './project-graph';
import { resolveBranchGraph } from './project-history';
import { withProjectLock } from './project-lock';
import { reconcileProjectProjection } from './project-projection';

/** Resolve the authoritative graph before the session starts watching documents. */
export async function openProjectDocuments(
	project: FsDir,
	repo: Repo,
	config: ProjectConfig,
	imported?: ProjectGraph,
	checkpointId?: ProjectCheckpointId
) {
	// Start queries, not waits. Repo shares them with find() below. The config
	// may be behind a checkout, so only history and the live root select URLs.
	const history = repo.findWithProgress<ProjectHistoryDocument>(config.historyUrl);
	if (!checkpointId && !imported) {
		repo.findWithProgress(config.rootUrl);
		const metadata = config.projections[GAME_METADATA_MEMBER_ID];
		if (metadata?.path === 'game.json') repo.findWithProgress(metadata.url);
	}
	const historyHandle = await history.whenReady();
	const document = historyHandle.doc();
	if (!isProjectHistoryDocument(document))
		throw new Error('The Automerge project history document is invalid.');
	const branchId = document.checkedOutBranchId;
	if (checkpointId) {
		const checkpoint = document.checkpoints[checkpointId];
		if (!checkpoint || checkpoint.branchId !== branchId)
			throw new Error('The selected checkpoint does not belong to the checked-out branch.');
		const graph = await resolveProjectGraphAtCheckpoint(repo, checkpoint, true);
		return { historical: true as const, historyHandle, branchId, graph };
	}

	const active = await resolveBranchGraph(
		repo,
		historyHandle,
		branchId,
		imported?.memberHandles ?? new Map()
	);
	const root = active.graph.projectHandle;
	const checkingOut = config.branchId !== branchId || config.rootUrl !== root.url;
	return withProjectLock(config.historyUrl, async () => {
		// Another tab can advance the projection while the documents are loading.
		const latest = await readProjectConfig(project);
		const current = latest?.branchId === branchId && latest.rootUrl === root.url;
		if (current) await waitForRootHeads(root, latest.rootHeads);
		// A checkout replaces the working tree; only that case needs every member.
		const graph =
			checkingOut || active.graph.project !== root.doc()
				? await resolveProjectGraph(
						repo,
						root,
						checkingOut ? undefined : active.graph.memberHandles
					)
				: active.graph;
		const ensured = await ensureRulesDocument(
			project,
			repo,
			graph,
			current ? latest : { ...config, branchId, rootUrl: root.url }
		);
		const repaired = await reconcileProjectProjection(project, repo, ensured.graph, ensured.config);
		return {
			historical: false as const,
			historyHandle,
			branchId,
			checkingOut,
			repaired,
			createdRules: ensured.createdRules
		};
	});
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
