import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import { decodeHeads, type Repo } from '@automerge/automerge-repo';
import { hasHeads } from '@automerge/automerge';
import { generateSetup, generatedHeader } from '@svg-table/table/setup';
import { svgToTable, TABLE_SVG_PATH } from '../../routes/games/[gameName]/setup/table';
import {
	hashBytes,
	readText,
	removeFile,
	snapshotFile,
	writeFile,
	type FileSnapshot
} from './filesystem';
import { resolveProjectGraph, sameHeads, type ProjectGraph } from './project-graph';
import {
	materializedStatesEqual,
	writeProjectConfig,
	type ProjectConfig,
	type ProjectProjection
} from './project-config';
import { classifyProjectFile, walkKnownFiles } from './project-files';
import { projectMemberCodec, serializeProjectMember } from './project-member-codec';
import type { ProjectMemberDocument } from './model';

// Derived locally, never a second editable Automerge document. Read the
// materialized SVG so undo, branch changes and external edits agree.
export async function projectSetup(fs: FsDir) {
	const output = 'setup/setup.generated.ts';
	const svg = await readText(fs, TABLE_SVG_PATH);
	const previous = await readText(fs, output);
	if (svg === undefined) {
		if (previous?.startsWith(generatedHeader)) await removeFile(fs, output);
		return;
	}
	if (previous !== undefined && !previous.startsWith(generatedHeader))
		throw new Error(`Cannot generate setup: ${output} contains handwritten code.`);
	const source = generateSetup(svgToTable(svg));
	if (previous !== source) await writeFile(fs, output, source);
}

/** Local recovery copies are outside discovery and network sync. Repeating recovery is idempotent. */
export async function preserveFile(fs: FsDir, id: string, path: string, snapshot: FileSnapshot) {
	const recovery = `.automerge/recovery/${id}/${snapshot.hash}/${path}`;
	await writeFile(fs, recovery, Uint8Array.from(snapshot.bytes).buffer);
	if ((await snapshotFile(fs, recovery))?.hash !== snapshot.hash)
		throw new Error(`Could not preserve ${path} at ${recovery}.`);
}

/**
 * Reconcile membership against the last on-disk projection, under the project lock.
 * Keep the old config durable until cleanup succeeds: it is also the deletion/rename
 * recovery journal. A crash or failed unlink must not turn old files into new imports.
 */
export async function reconcileProjectProjection(
	fs: FsDir,
	repo: Repo,
	graph: ProjectGraph,
	config: ProjectConfig,
	imports: ReadonlyMap<string, ProjectProjection> = new Map()
): Promise<{ graph: ProjectGraph; config: ProjectConfig; reconcileMemberIds: string[] }> {
	// Older configs did not store deck identity. Recover it from their recorded root
	// version before advancing rootHeads, including for lazily loaded replacements.
	const needsBaseline = Object.values(config.projections).some(
		(entry) => !entry.componentId && classifyProjectFile(entry.path)?.componentName
	);
	const baseline =
		needsBaseline &&
		config.rootUrl === graph.projectHandle.url &&
		(sameHeads(graph.projectHandle.heads(), config.rootHeads) ||
			hasHeads(graph.projectHandle.doc()!, decodeHeads(config.rootHeads)))
			? graph.projectHandle.view(config.rootHeads).doc()
			: undefined;
	const previous = Object.fromEntries(
		Object.entries(config.projections).map(([id, projection]) => {
			const componentId = projection.componentId ?? baseline?.members[id]?.componentId;
			return [id, { ...projection, ...(componentId ? { componentId } : {}) }];
		})
	);
	const previousByPath = new Map(
		Object.entries(previous).map(([id, projection]) => [projection.path, { id, projection }])
	);
	while (true) {
		if (graph.project !== graph.projectHandle.doc())
			graph = await resolveProjectGraph(repo, graph.projectHandle, graph.memberHandles);
		const root = graph.projectHandle;
		const document = graph.project;
		const heads = root.heads();
		if (root.doc() !== document) continue;
		const membersByPath = new Map(
			Object.entries(document.members).map(([id, member]) => [member.path, { id, member }])
		);
		const paths = new Set(membersByPath.keys());
		const retired = new Map(
			Object.entries(previous).filter(
				([id, projection]) =>
					document.members[id]?.path !== projection.path && !paths.has(projection.path)
			)
		);
		// Also preserve newly edited/added recognized files in a deleted deck. Notes and
		// other unmanaged files remain in place, but their folder never creates a deck.
		const folders = new Map<string, string>();
		for (const [id, projection] of Object.entries(previous)) {
			const name = classifyProjectFile(projection.path)?.componentName;
			if (
				name &&
				projection.componentId &&
				document.components[projection.componentId]?.name !== name
			)
				folders.set(`components/${name}`, id);
		}
		const cleanup = new Map(
			[...retired].map(([id, projection]) => [projection.path, { id, hash: projection.hash }])
		);
		for (const [folder, id] of folders) {
			for (const path of await walkKnownFiles(fs, folder)) {
				if (!paths.has(path) && !cleanup.has(path)) cleanup.set(path, { id, hash: null });
			}
		}
		let retry = false;
		for (const [path, retired] of cleanup) {
			const actual = await snapshotFile(fs, path);
			if (root.doc() !== document) break;
			if (!actual) continue;
			if (actual.hash !== retired.hash) {
				await preserveFile(fs, retired.id, path, actual);
				const moved = document.members[retired.id];
				const projection = config.projections[retired.id];
				// Renames retain identity: merge a valid offline edit into that same
				// document instead of treating it as an addition at the retired path.
				if (
					moved &&
					projection?.path === path &&
					moved.url === projection.url &&
					projectMemberCodec(moved.kind).mutable
				) {
					const handle = await repo.find<ProjectMemberDocument>(moved.url);
					if (root.doc() !== document) break;
					graph.memberHandles.set(retired.id, handle);
					const previousDocument = handle.view(projection.heads).fullDoc();
					const imported = handle.changeAt(
						projection.heads,
						(value) =>
							projectMemberCodec(moved.kind).apply(
								value,
								actual.bytes,
								{
									hash: actual.hash,
									allowMissingIds: true
								},
								previousDocument
							),
						{ message: `Import external ${path} before rename` }
					);
					await repo.flush([handle.documentId]);
					const accepted = {
						...projection,
						heads: imported ?? projection.heads,
						hash: actual.hash
					};
					previous[retired.id] = accepted;
					previousByPath.set(path, { id: retired.id, projection: accepted });
					config = { ...config, projections: { ...config.projections, [retired.id]: accepted } };
					await writeProjectConfig(fs, config);
				}
			}
			const checked = await snapshotFile(fs, path);
			if (root.doc() !== document) break;
			if (checked?.hash !== actual.hash) {
				retry = true;
				break;
			}
			await removeFile(fs, path);
		}
		if (retry || root.doc() !== document) continue;
		if (cleanup.has(TABLE_SVG_PATH)) await projectSetup(fs);

		// Remove only empty parents; never recursively delete unmanaged files.
		const directories = new Set<string>();
		for (const path of cleanup.keys()) {
			const parts = path.split('/');
			while (parts.length > 2) {
				parts.pop();
				directories.add(parts.join('/'));
			}
		}
		for (const path of [...directories].sort((a, b) => b.length - a.length)) {
			const entries = await fs.list(path);
			if (root.doc() !== document) break;
			if (entries.error?.name === 'NotFoundError' || (!entries.error && entries.data.length))
				continue;
			if (entries.error) throw new Error(entries.error.message, { cause: entries.error });
			await removeFile(fs, path);
		}
		if (root.doc() !== document) continue;

		// A replacement may not be loaded yet. Keep its predecessor's baseline so
		// an offline edit at the reused path remains distinguishable from new content.
		const projections: ProjectConfig['projections'] = Object.fromEntries(
			Object.entries(previous).filter(([, projection]) => {
				const replacement = membersByPath.get(projection.path);
				return replacement && !graph.memberHandles.has(replacement.id);
			})
		);
		const reconcileMemberIds: string[] = [];
		for (const [id, member] of Object.entries(document.members)) {
			const existing = previous[id];
			const imported = imports.get(id);
			const handle = graph.memberHandles.get(id);
			if (imported?.url === member.url && imported.path === member.path) {
				projections[id] = imported;
			} else if (existing?.url === member.url && existing.path === member.path) {
				projections[id] = existing;
			} else if (handle) {
				const actual = await snapshotFile(fs, member.path);
				const predecessor = previousByPath.get(member.path);
				// A replacement at the same path must not silently overwrite an offline edit.
				if (
					actual &&
					predecessor &&
					actual.hash !== predecessor.projection.hash &&
					actual.hash !== (await hashBytes(serializeProjectMember(member.kind, handle.doc()!)))
				) {
					await preserveFile(fs, predecessor.id, member.path, actual);
				}
				projections[id] = {
					path: member.path,
					url: member.url,
					heads: handle.heads(),
					hash: actual?.hash ?? null,
					materializeOnly: true
				};
			} else if (existing) {
				// Retain the old identity until this lazy-loaded replacement is available.
				projections[id] = existing;
			}
			const projection = projections[id];
			if (
				projection &&
				member.componentId &&
				projection.url === member.url &&
				projection.path === member.path
			)
				projections[id] = { ...projection, componentId: member.componentId };
			if (
				handle &&
				projection &&
				(projection.materializeOnly ||
					!materializedStatesEqual(projection, { heads: handle.heads(), hash: projection.hash }))
			) {
				reconcileMemberIds.push(id);
			}
		}
		if (root.doc() !== document) continue;
		const next: ProjectConfig = {
			...config,
			rootUrl: root.url,
			rootHeads: heads,
			projections
		};
		if (JSON.stringify(next) !== JSON.stringify(config)) await writeProjectConfig(fs, next);
		return { graph, config: next, reconcileMemberIds };
	}
}
