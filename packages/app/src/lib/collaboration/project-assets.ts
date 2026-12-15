import type { AutomergeUrl, DocHandle } from '@automerge/automerge-repo';
import { hashBytes } from './filesystem';
import { isBinaryFileDocument, type ProjectDocument, type ProjectMemberDocument } from './model';
import { projectIndex } from './project-graph';
import { createSubscriber } from 'svelte/reactivity';

// A changed Automerge document has a new identity, even if its URL is unchanged.
const hashes = new WeakMap<ProjectMemberDocument, Promise<string>>();
export async function verifiedAsset(
	document: ProjectMemberDocument | undefined,
	expected: string,
	path: string
) {
	if (!isBinaryFileDocument(document)) throw new Error(`Invalid binary asset: ${path}`);
	const hash = hashes.get(document) ?? hashBytes(document.content);
	hashes.set(document, hash);
	if ((await hash) !== expected) throw new Error(`Binary asset ${path} failed hash verification.`);
	return document.content;
}

/** Immutable resources belong to the session, not to an individual preview. */
export function createProjectAssets(
	root: () => ProjectDocument,
	load: (id: string, url: AutomergeUrl) => Promise<DocHandle<ProjectMemberDocument>>,
	discover?: (path: string) => Promise<void>
) {
	const resources = new Map<string, Promise<{ blob: Blob; url: string }>>();
	let invalidate: (() => void) | undefined;
	const observe = createSubscriber((update) => {
		invalidate = update;
		return () => {
			invalidate = undefined;
		};
	});
	let closed = false;
	return {
		invalidate: () => invalidate?.(),
		paths() {
			observe();
			const project = root();
			return Array.from(projectIndex(project).keys()).filter((path) => path.startsWith('assets/'));
		},
		async get(path: string, type: string) {
			observe();
			// A referenced file may have been added offline. Give this one path
			// foreground priority instead of waiting for background discovery.
			if (!closed && discover && !projectIndex(root()).has(path)) await discover(path);
			while (!closed) {
				const project = root();
				const id = projectIndex(project).get(path);
				if (!id) return;
				const { kind, url, hash } = project.members[id];
				if (kind !== 'asset' || !hash) return;
				const key = `${url}:${hash}:${type}`;
				let pending = resources.get(key);
				if (!pending) {
					pending = load(id, url).then(async (handle) => {
						const bytes = await verifiedAsset(handle.doc(), hash, path);
						const blob = new Blob([Uint8Array.from(bytes)], { type });
						return { blob, url: URL.createObjectURL(blob) };
					});
					resources.set(key, pending);
					void pending.catch(() => resources.delete(key));
				}
				const resource = await pending;
				if (project === root() && !closed) return resource;
			}
		},
		destroy() {
			closed = true;
			for (const resource of resources.values())
				void resource.then(
					({ url }) => URL.revokeObjectURL(url),
					() => {}
				);
			resources.clear();
		}
	};
}
