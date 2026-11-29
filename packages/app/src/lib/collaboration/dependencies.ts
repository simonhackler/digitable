import type {
	ProjectInputPath,
	ProjectMemberKind,
	ProjectMemberKindFor,
	ProjectMemberPathFor
} from './model';
import type { ProjectSnapshot } from './project-session';
import type { RequiredMember } from './required-documents.svelte';
import { classifyProjectFile } from './project-files';

export type MemberDependency<K extends ProjectMemberKind = ProjectMemberKind> = {
	type: 'member';
	kind: K;
	path: ProjectMemberPathFor<K>;
	optional: boolean;
};

export function member<const P extends ProjectInputPath>(path: P) {
	const classification = classifyProjectFile(path);
	if (!classification) throw new Error(`Unrecognized project file: ${path}`);
	return {
		type: 'member',
		kind: classification.kind as ProjectMemberKindFor<P>,
		path,
		optional: false
	} as const;
}

export function optional<K extends ProjectMemberKind>(dependency: MemberDependency<K>) {
	return { ...dependency, optional: true } as const;
}

export function collection<K extends ProjectMemberKind>(kind: K, scope: string) {
	return { type: 'collection', kind, scope } as const;
}

export function snapshot() {
	return { type: 'snapshot' } as const;
}

export type ProjectDependency =
	| MemberDependency
	| {
			type: 'collection';
			kind: ProjectMemberKind;
			scope: string;
	  }
	| { type: 'snapshot' };
export type ProjectDependencies = Record<string, ProjectDependency>;
type RequiredDocument<D extends ProjectDependency> = D extends { type: 'snapshot' }
	? ProjectSnapshot
	: D extends { type: 'collection'; kind: infer K extends ProjectMemberKind }
		? RequiredMember<K>[]
		: D extends MemberDependency<infer K>
			? RequiredMember<K, D['optional']>
			: never;
export type RequiredDocuments<D extends ProjectDependencies> = {
	[P in keyof D]: RequiredDocument<D[P]>;
};
