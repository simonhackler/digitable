import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import { hasHeads, view } from '@automerge/automerge';
import { decodeHeads, type Repo } from '@automerge/automerge-repo';
import { Ok, trySync } from 'wellcrafted/result';
import { TABLE_SVG_PATH } from '../../routes/games/[gameName]/setup/table';
import { decodeText, hashBytes, snapshotFile, writeFile } from './filesystem';
import { isTextFileDocument } from './model';
import { verifiedAsset } from './project-assets';
import {
	materializedStatesEqual,
	readPendingMaterialization,
	removePendingMaterialization,
	writePendingMaterialization,
	writeProjectConfig,
	type ProjectConfig
} from './project-config';
import { projectIndex, sameHeads, type ProjectGraph } from './project-graph';
import { isRequiredProjectMember } from './project-files';
import { projectMemberCodec } from './project-member-codec';
import { preserveFile, projectSetup } from './project-projection';

export type ReconciliationStatus =
	| { state: 'idle' }
	| { state: 'syncing' }
	| { state: 'error'; scope: 'member'; memberId: string; path: string; message: string }
	| { state: 'error'; scope: 'checkpoint' | 'project'; path: string; message: string };

/** One bounded batch under the project lock. Only the session schedules work. */
export async function reconcileProjectFiles(
	fs: FsDir,
	repo: Repo,
	graph: ProjectGraph,
	config: ProjectConfig,
	paths: string[],
	changed: (paths: string[]) => void,
	report: (path: string, cause?: unknown) => Promise<void>,
	restore?: { path: string; hash: string | null }
): Promise<void> {
	const completed: string[] = [];
	const index = projectIndex(graph.project);
	// This batch owns one copy; don't copy the entire project for each file.
	config = { ...config, projections: { ...config.projections } };

	async function reconcile(path: string) {
		await reconcileMember(path);
		if (path === TABLE_SVG_PATH) await projectSetup(fs);
	}

	async function reconcileMember(path: string) {
		const id = index.get(path);
		const handle = id && graph.memberHandles.get(id);
		if (!id || !handle) {
			if (restore) throw new Error(`No valid version of ${path} is available.`);
			return;
		}
		const member = graph.project.members[id];
		const codec = projectMemberCodec(member.kind);
		function current() {
			const latest = graph.projectHandle.doc()?.members[id!];
			if (latest?.path === path && latest.url === member.url) return true;
			changed([path]);
			return false;
		}
		if (!current()) return;
		let projection = config.projections[id];
		if (!projection || projection.path !== path || projection.url !== handle.url)
			throw new Error(`Projection configuration does not match ${path}.`);

		const pending = await readPendingMaterialization(fs, id);
		if (pending) {
			const hash = (await snapshotFile(fs, pending.path))?.hash ?? null;
			if (
				pending.path === path &&
				materializedStatesEqual(projection, pending.before) &&
				hash === pending.after.hash
			) {
				projection = { ...projection, ...pending.after };
				delete projection.materializeOnly;
				config.projections[id] = projection;
				await writeProjectConfig(fs, config);
			}
			await removePendingMaterialization(fs, id);
		}

		if (
			codec.mutable &&
			!projection.materializeOnly &&
			!sameHeads(handle.heads(), projection.heads) &&
			!hasHeads(handle.fullDoc(), decodeHeads(projection.heads))
		)
			throw new Error(`Automerge document for ${path} has not loaded the projected heads yet.`);

		const actual = await snapshotFile(fs, path);
		const hash = actual?.hash ?? null;
		if (restore) {
			if (!codec.mutable || restore.path !== path)
				throw new Error(`No valid version of ${path} is available.`);
			if (hash !== restore.hash)
				throw new Error(
					`${path} changed since the error was shown. Review the file before restoring it.`
				);
		}
		if (projection.materializeOnly && actual && hash !== projection.hash)
			await preserveFile(fs, id, path, actual);

		// Two clients can import the same save at the same base revision.
		// Automerge then interleaves identical JSON insertions character by character.
		// Only repair when every independent version agrees on the exact valid text.
		if (member.kind === 'feedback-registry' && handle.heads().length > 1) {
			const versions = decodeHeads(handle.heads()).map((head) => view(handle.fullDoc(), [head]));
			const first = versions[0];
			const merged = handle.doc();
			if (
				isTextFileDocument(first) &&
				isTextFileDocument(merged) &&
				merged.content !== first.content &&
				versions.every(
					(version) => isTextFileDocument(version) && version.content === first.content
				)
			) {
				codec.serialize(first);
				handle.change(
					(draft) => {
						// Replace atomically so concurrent repairs cannot duplicate the text again.
						if (isTextFileDocument(draft)) draft.content = first.content;
					},
					{ message: 'Reconcile identical playtest registry saves' }
				);
			}
		}

		// The file may have been written by a peer before its projection was persisted.
		// In that case only advance the projection, without replaying the edit.
		const external = !projection.materializeOnly && hash !== projection.hash;
		const live = external && actual ? handle.doc() : undefined;
		const alreadyApplied =
			actual && isTextFileDocument(live) && live.content === decodeText(actual.bytes);
		if (external && !alreadyApplied) {
			// Inventory owns deletions and immutable replacements. Never recreate
			// a removed file just because a document edit was queued first.
			if (!codec.mutable || (!actual && !isRequiredProjectMember(member.kind))) {
				changed([path]);
				return;
			}
			// A correction made before the restore dialog opened must win.
			if (
				actual &&
				(!restore ||
					trySync({
						try: () => codec.seed(actual.bytes, { hash: actual.hash }),
						catch: () => Ok(null)
					}).data)
			) {
				if (!current()) return;
				const previous = handle.view(projection.heads).fullDoc();
				const imported = handle.changeAt(
					projection.heads,
					(document) => codec.apply(document, actual.bytes, { hash: actual.hash }, previous),
					{ message: `Import external ${path}` }
				);
				// Persist the accepted external branch, even if a concurrent edit
				// interrupts the following write of the merged document.
				await repo.flush([handle.documentId]);
				if (!current()) return;
				projection = { ...projection, heads: imported ?? projection.heads, hash };
				config.projections[id] = projection;
				await writeProjectConfig(fs, config);
			}
		} else if (
			codec.mutable &&
			!projection.materializeOnly &&
			hash === projection.hash &&
			sameHeads(handle.heads(), projection.heads)
		) {
			return;
		}

		const document = handle.doc();
		if (!document) throw new Error(`Automerge document for ${path} is unavailable.`);
		const heads = handle.heads();
		const bytes = codec.mutable
			? codec.serialize(document)
			: await verifiedAsset(document, member.hash!, path);
		const desired = { heads, hash: member.hash ?? (await hashBytes(bytes)) };
		if (
			!projection.materializeOnly &&
			hash === desired.hash &&
			materializedStatesEqual(desired, projection)
		)
			return;
		await repo.flush([handle.documentId]);
		if (!current()) return;
		await writePendingMaterialization(fs, {
			version: 1,
			memberId: id,
			path,
			before: { heads: projection.heads, hash: projection.hash },
			after: desired
		});
		async function revalidate(expected: string | null) {
			const latest = await snapshotFile(fs, path);
			if (!current()) return false;
			if ((latest?.hash ?? null) === expected) return true;
			await removePendingMaterialization(fs, id!);
			if (restore) throw new Error(`${path} changed while restoring it.`);
			changed([path]);
			return false;
		}
		if (!(await revalidate(hash))) return;
		if (hash !== desired.hash) {
			await writeFile(fs, path, Uint8Array.from(bytes).buffer);
			if (!(await revalidate(desired.hash))) return;
		}
		config.projections[id] = {
			path,
			url: member.url,
			...(member.componentId ? { componentId: member.componentId } : {}),
			...desired
		};
		completed.push(id);
	}

	for (const path of paths) {
		if (restore) await reconcile(path);
		else
			await reconcile(path).then(
				() => report(path),
				(cause: unknown) => report(path, cause)
			);
	}
	// Each successful write remains recoverable until the whole batch's
	// projection is durable. Interrupted batches replay the individual journals.
	if (completed.length) {
		await writeProjectConfig(fs, config);
		await Promise.all(completed.map((id) => removePendingMaterialization(fs, id)));
	}
}
