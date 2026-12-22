import { joinFsPath, parseFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import { hashBytes, readFile } from './filesystem';
import {
	projectMemberCodec,
	seedProjectMember,
	type ProjectMemberSeed
} from './project-member-codec';
import type { ProjectMemberKind } from './model';

export type ProjectFileSource = {
	path: string;
	kind: ProjectMemberKind;
	componentName?: string;
	side?: 'front' | 'back';
	snapshot: ProjectFileFingerprint;
	seed(): ProjectMemberSeed;
};

export type ProjectFileFingerprint = {
	hash: string;
};

export function projectMemberId(): string {
	return crypto.randomUUID();
}

export function projectComponentId(): string {
	return crypto.randomUUID();
}

/** Missing working copies of these members are restored, never interpreted as deletions. */
export function isRequiredProjectMember(kind: ProjectMemberKind) {
	return kind === 'game-metadata' || kind === 'rules';
}

export async function scanProjectFiles(
	project: FsDir,
	requestedPaths?: readonly string[],
	knownKind?: (path: string) => ProjectMemberKind | undefined
): Promise<{
	files: ProjectFileSource[];
	present: Set<string>;
	scope: readonly string[] | null;
}> {
	const paths = requestedPaths
		? [
				...new Set(
					(
						await Promise.all(
							requestedPaths.map((path) =>
								classifyProjectFile(path) ? [path] : walkKnownFiles(project, path)
							)
						)
					).flat()
				)
			]
		: await walkKnownFiles(project);
	const files: ProjectFileSource[] = [];
	const present = new Set<string>();
	for (let index = 0; index < paths.length; index += 4) {
		files.push(
			...(
				await Promise.all(
					paths.slice(index, index + 4).map(async (path) => {
						// Required members need no existence check. Reconciliation reads
						// the working copy under the project lock, including external edits.
						const kind = knownKind?.(path);
						if (kind && isRequiredProjectMember(kind)) return [];
						const file = await readFile(project, path);
						if (!file) return [];
						present.add(path);
						if (kind && projectMemberCodec(kind).mutable) return [];
						return [await projectFileSource(path, new Uint8Array(await file.arrayBuffer()))];
					})
				)
			).flat()
		);
	}
	return { files, present, scope: requestedPaths ?? null };
}

export async function projectFileSource(
	path: string,
	bytes: Uint8Array
): Promise<ProjectFileSource> {
	const parsed = parseFsPath('read', path);
	if (parsed.error) throw new Error(parsed.error.message);
	const classification = classifyProjectFile(path);
	if (!classification) throw new Error(`Unsupported project file path ${path}.`);
	const hash = await hashBytes(bytes);
	return {
		path,
		...classification,
		snapshot: { hash },
		seed: () => seedProjectMember(classification.kind, bytes, { hash, allowMissingIds: true })
	};
}

export function classifyProjectFile(path: string):
	| {
			kind: ProjectMemberKind;
			componentName?: string;
			side?: 'front' | 'back';
	  }
	| undefined {
	if (path === 'game.json') return { kind: 'game-metadata' };
	if (path === 'rules.md') return { kind: 'rules' };
	if (path === 'game.ts') return { kind: 'code-flow' };
	if (path === 'setup/table.svg') return { kind: 'table-setup' };
	if (path === 'feedback/playtests.json') return { kind: 'feedback-registry' };
	if (/^feedback\/.+\.md$/i.test(path)) return { kind: 'feedback-markdown' };
	if (path.startsWith('assets/') && path.length > 'assets/'.length) return { kind: 'asset' };
	const component = /^components\/([^/]+)\/(front\.svg|back\.svg|data\.csv)$/.exec(path);
	if (!component) return undefined;
	if (component[2] === 'data.csv') {
		return { kind: 'component-data', componentName: component[1] };
	}
	return {
		kind: 'component-svg',
		componentName: component[1],
		side: component[2] === 'front.svg' ? 'front' : 'back'
	};
}

export async function walkKnownFiles(project: FsDir, path = ''): Promise<string[]> {
	const listed = path ? await project.list(path) : await project.list();
	if (listed.error?.name === 'NotFoundError') return [];
	if (listed.error?.name === 'WrongKindError') return classifyProjectFile(path) ? [path] : [];
	if (listed.error) throw new Error(listed.error.message, { cause: listed.error });
	const paths: string[] = [];
	// Discovery yields between directories instead of flooding the filesystem with background reads.
	for (const entry of listed.data) {
		if (entry.name.startsWith('.') || (!path && entry.name === 'tts-export')) continue;
		const child = path ? joinFsPath(path, entry.name) : entry.name;
		if (entry.kind === 'directory') paths.push(...(await walkKnownFiles(project, child)));
		if (entry.kind === 'file' && classifyProjectFile(child)) paths.push(child);
	}
	return paths.sort();
}
