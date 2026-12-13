import { updateText, type ChangeFn, type Doc, type DocHandle } from '@automerge/automerge-repo';
import {
	createSvgDocumentBinding,
	isStoredSvgDocument,
	type SvgDocumentBinding,
	type StoredSvgDocument
} from '@svg-table/svgeditor';
import { untrack } from 'svelte';
import type { ProjectDependencies, RequiredDocuments } from './dependencies';
import { createDocumentState } from './document-state.svelte';
import {
	isTextFileDocument,
	type ProjectMemberDocumentFor,
	type ProjectMemberKind,
	type ProjectMemberPathFor
} from './model';
import type { ProjectMemberRef, ProjectSnapshot } from './project-session';
import { classifyProjectFile } from './project-files';
import { includesFsPath } from '$lib/components/file-browser/adapters/watch';
import {
	feedbackRegistrySchema,
	parseFeedbackRegistry,
	type FeedbackRegistry
} from './document-schemas';
import { projectMemberCodec } from './project-member-codec';
import { tableSvgMaterializer } from './svg-file';
import { Ok, trySync } from 'wellcrafted/result';

type DocumentValue<K extends ProjectMemberKind> = K extends 'feedback-registry'
	? FeedbackRegistry
	: ProjectMemberDocumentFor<K>;

export type DocumentError = {
	path: string;
	message: string;
	/** Revision of the rejected file. Undefined means it could not be read. */
	hash?: string | null;
};

export type RequiredMember<K extends ProjectMemberKind, Optional extends boolean = false> = {
	readonly path: ProjectMemberPathFor<K>;
	readonly kind: K;
	readonly id: string | undefined;
	readonly handle:
		| DocHandle<ProjectMemberDocumentFor<K>>
		| (true extends Optional ? undefined : never);
	readonly document: Doc<DocumentValue<K>> | null;
	readonly error: DocumentError | null;
	readonly canRestore: boolean;
	change(change: ChangeFn<DocumentValue<K>>): void;
} & (K extends 'component-svg' | 'table-setup'
	? {
			readonly svg: string;
			readonly svgRevision: number;
			readonly heads: SvgDocumentBinding['heads'];
			readonly svgHandle: DocHandle<StoredSvgDocument> | undefined;
			changeSvg: SvgDocumentBinding['change'];
			changeSvgAttributes: SvgDocumentBinding['changeAttributes'];
		}
	: object);

/** Session-owned adapters. A page scope keeps its adapters alive even while showing recovery UI. */
export function createRequiredDocuments({
	find,
	members,
	readOnly
}: {
	find: (path: string) => ProjectMemberRef<ProjectMemberKind> | undefined;
	members: () => ProjectMemberRef<ProjectMemberKind>[];
	readOnly: boolean;
}) {
	let failures: Record<string, DocumentError> = $state.raw({});
	let inventory = $state.raw(members());
	const adapters = new Map<string, ReturnType<typeof createAdapter>>();
	const scopes = new Set<ProjectDependencies>();
	const loaded = new Set<string>();

	function matches(dependencies: ProjectDependencies, path: string) {
		return Object.values(dependencies).some(
			(dependency) =>
				dependency.type === 'snapshot' ||
				(dependency.type === 'member'
					? dependency.path === path
					: includesFsPath([dependency.scope], path) &&
						classifyProjectFile(path)?.kind === dependency.kind)
		);
	}

	function createAdapter(path: string, kind: ProjectMemberKind) {
		let required = $state(false);
		let reference = $state.raw<ProjectMemberRef<ProjectMemberKind>>();
		let state =
			$state.raw<
				ReturnType<typeof createDocumentState<ProjectMemberDocumentFor<ProjectMemberKind>>>
			>();
		let svg = $state.raw<SvgDocumentBinding>();
		let feedback = $state.raw<FeedbackRegistry | null>(null);
		function destroy() {
			state?.destroy();
			svg?.destroy();
		}
		function refresh() {
			const next = find(path);
			if (next?.handle === reference?.handle) return;
			destroy();
			const previous = next?.handle.doc();
			if (next?.kind === 'table-setup' && isTextFileDocument(previous) && !readOnly) {
				const incoming = tableSvgMaterializer.parse(previous.content, {
					hash: String(next.handle.documentId)
				});
				next.handle.change(
					(document) => {
						if (isTextFileDocument(document)) tableSvgMaterializer.apply(document, incoming);
					},
					{ message: 'Upgrade table setup to structured SVG' }
				);
			}
			reference = next;
			state = next
				? createDocumentState(next.handle, (current) => {
						if (kind === 'feedback-registry')
							feedback = isTextFileDocument(current)
								? trySync({
										try: () => parseFeedbackRegistry(current.content),
										catch: () => Ok(null)
									}).data
								: null;
					})
				: undefined;
			if (!next) feedback = null;
			svg =
				next && isStoredSvgDocument(next.handle.doc())
					? createSvgDocumentBinding(next.handle as DocHandle<StoredSvgDocument>)
					: undefined;
		}
		refresh();
		const value = {
			path,
			kind,
			get id() {
				return reference?.id;
			},
			get handle() {
				return reference?.handle;
			},
			get document() {
				return kind === 'feedback-registry' ? feedback : (state?.current ?? null);
			},
			get error() {
				return (
					failures[path] ??
					(required && loaded.has(path) && !reference
						? { path, message: `Required project file ${path} is unavailable.` }
						: null)
				);
			},
			get canRestore() {
				const current = state?.current;
				if (
					readOnly ||
					!current ||
					!projectMemberCodec(kind).mutable ||
					failures[path]?.hash === undefined
				)
					return false;
				return trySync({
					try: () => {
						projectMemberCodec(kind).serialize(current);
						return true;
					},
					catch: () => Ok(false)
				}).data;
			},
			get svg() {
				return (
					svg?.current ??
					(kind === 'table-setup' && isTextFileDocument(state?.current)
						? state.current.content
						: '')
				);
			},
			get svgHandle() {
				return svg ? (reference?.handle as DocHandle<StoredSvgDocument>) : undefined;
			},
			get svgRevision() {
				return svg?.revision ?? 0;
			},
			get heads() {
				return svg?.heads ?? [];
			},
			change(change: ChangeFn<DocumentValue<ProjectMemberKind>>) {
				if (readOnly) throw new Error('This checkpoint is read only.');
				if (!projectMemberCodec(kind).mutable)
					throw new Error(`${path} must be replaced rather than edited.`);
				if (failures[path]) throw new Error(failures[path].message);
				if (!state) throw new Error(`Required project file ${path} is unavailable.`);
				if (kind === 'feedback-registry' && isTextFileDocument(state.current)) {
					const next = parseFeedbackRegistry(state.current.content);
					change(next);
					const content = `${JSON.stringify(feedbackRegistrySchema.parse(next), null, 2)}\n`;
					state.change((draft) => {
						if (isTextFileDocument(draft)) updateText(draft, ['content'], content);
					});
					return;
				}
				state.change((draft) => {
					change(draft);
					projectMemberCodec(kind).serialize(draft);
				});
			},
			changeSvg(...args: Parameters<SvgDocumentBinding['change']>) {
				if (readOnly) throw new Error('This checkpoint is read only.');
				if (failures[path]) throw new Error(failures[path].message);
				if (!svg) throw new Error(`Required SVG ${path} is unavailable.`);
				return svg.change(...args);
			},
			changeSvgAttributes(...args: Parameters<SvgDocumentBinding['changeAttributes']>) {
				if (readOnly) throw new Error('This checkpoint is read only.');
				if (failures[path]) throw new Error(failures[path].message);
				if (!svg) throw new Error(`Required SVG ${path} is unavailable.`);
				return svg.changeAttributes(...args);
			}
		};
		return {
			value,
			refresh,
			destroy,
			require: () => {
				required = true;
			}
		};
	}

	function get(path: string, kind: ProjectMemberKind, required = false) {
		const existing = adapters.get(path);
		if (existing) {
			if (required) existing.require();
			return existing.value;
		}
		const adapter = untrack(() => createAdapter(path, kind));
		if (required) adapter.require();
		adapters.set(path, adapter);
		return adapter.value;
	}

	function releaseUnused() {
		for (const [path, adapter] of adapters) {
			if ([...scopes].some((scope) => matches(scope, path))) continue;
			adapter.destroy();
			adapters.delete(path);
		}
	}

	return {
		get errors() {
			return Object.values(failures);
		},
		get,
		report(path: string, error: DocumentError | null) {
			untrack(() => {
				const initial = !loaded.has(path);
				loaded.add(path);
				const previous = failures[path];
				if (initial || previous?.message !== error?.message || previous?.hash !== error?.hash) {
					const errors = { ...failures };
					delete errors[path];
					if (error) errors[path] = error;
					failures = errors;
				}
				for (const adapter of adapters.values()) adapter.refresh();
				const next = members();
				if (
					next.length !== inventory.length ||
					next.some(
						(member, index) =>
							member.path !== inventory[index].path ||
							member.id !== inventory[index].id ||
							member.handle !== inventory[index].handle
					)
				)
					inventory = next;
			});
		},
		observe(initial: ProjectDependencies) {
			let dependencies = $state.raw(initial);
			scopes.add(dependencies);
			return {
				update(next: ProjectDependencies) {
					scopes.delete(dependencies);
					dependencies = next;
					scopes.add(next);
					releaseUnused();
				},
				get errors() {
					void inventory;
					const errors = Object.values(failures).filter((error) =>
						matches(dependencies, error.path)
					);
					for (const dependency of Object.values(dependencies)) {
						if (dependency.type !== 'member' || dependency.optional || !loaded.has(dependency.path))
							continue;
						if (!find(dependency.path) && !errors.some((error) => error.path === dependency.path))
							errors.push({
								path: dependency.path,
								message: `Required project file ${dependency.path} is unavailable.`
							});
					}
					return errors.sort((a, b) => a.path.localeCompare(b.path));
				},
				destroy() {
					scopes.delete(dependencies);
					releaseUnused();
				}
			};
		},
		resolve<D extends ProjectDependencies>(
			dependencies: D,
			snapshots: Record<string, ProjectSnapshot> = {}
		): RequiredDocuments<D> {
			for (const dependency of Object.values(dependencies)) {
				if (dependency.type === 'member')
					get(dependency.path, dependency.kind, !dependency.optional);
			}
			return Object.defineProperties(
				{},
				Object.fromEntries(
					Object.entries(dependencies).map(([key, dependency]) => [
						key,
						{
							enumerable: true,
							get() {
								if (dependency.type === 'snapshot') return snapshots[key];
								if (dependency.type === 'member') return get(dependency.path, dependency.kind);
								return inventory
									.filter(
										(member) =>
											member.kind === dependency.kind &&
											includesFsPath([dependency.scope], member.path)
									)
									.map((member) => get(member.path, member.kind));
							}
						}
					])
				)
			) as RequiredDocuments<D>;
		},
		destroy() {
			for (const adapter of adapters.values()) adapter.destroy();
			adapters.clear();
			scopes.clear();
		}
	};
}

export type RequiredDocumentRegistry = ReturnType<typeof createRequiredDocuments>;
