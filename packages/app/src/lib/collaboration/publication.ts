import {
	restorePublication,
	type PublicationFile,
	type PublicationSource
} from '@digitable/project';
import type { AutomergeUrl, Doc, UrlHeads } from '@automerge/automerge-repo';
import type { ProjectDocument, ProjectMemberDocument, ProjectMemberKind } from './model';
import type { ProjectSnapshot, ProjectSnapshotMember } from './project-session';

export type { PublicationFile };
export type { ProjectSnapshot } from './project-session';

export function createSnapshot(
	rootUrl: AutomergeUrl,
	rootHeads: UrlHeads,
	components: ProjectDocument['components'],
	members: {
		id: string;
		kind: ProjectMemberKind;
		path: string;
		componentId?: string;
		heads: UrlHeads;
		document: Doc<ProjectMemberDocument>;
	}[]
): ProjectSnapshot {
	const byPath = new Map(members.map((member) => [member.path, member]));
	return {
		rootUrl,
		rootHeads,
		components: Object.entries(components).map(([id, component]) => ({ id, name: component.name })),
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

export function sourceSnapshot({ pin, components, documents }: PublicationSource) {
	return createSnapshot(
		pin.rootUrl,
		pin.rootHeads,
		components,
		pin.members.flatMap((member) => {
			const document = documents.get(member.id);
			return document ? [{ ...member, document }] : [];
		})
	);
}

export function publicationSnapshot(files: readonly PublicationFile[]): ProjectSnapshot {
	return sourceSnapshot(restorePublication(files));
}
