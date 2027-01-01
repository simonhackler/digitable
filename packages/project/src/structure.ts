import { isValidAutomergeUrl } from '@automerge/automerge-repo';
import {
	GAME_METADATA_MEMBER_ID,
	isBinaryFileDocument,
	type ProjectDocument,
	type ProjectMemberKind
} from './model';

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

export function validateProjectStructure(project: ProjectDocument): string[] {
	const errors: string[] = [];
	const metadata = Object.entries(project.members).filter(
		([, member]) => member.kind === 'game-metadata'
	);
	if (
		metadata.length !== 1 ||
		metadata[0]?.[0] !== GAME_METADATA_MEMBER_ID ||
		project.members[GAME_METADATA_MEMBER_ID]?.path !== 'game.json'
	) {
		errors.push('The project must contain exactly one $metadata game.json member.');
	}
	const paths = new Set<string>();
	for (const [id, member] of Object.entries(project.members)) {
		if (!isValidAutomergeUrl(member.url)) errors.push(`Member ${member.path} has an invalid URL.`);
		const classification = classifyProjectFile(member.path);
		if (!classification || classification.kind !== member.kind) {
			errors.push(`Member ${member.path} is not a recognized ${member.kind} path.`);
		}
		if (paths.has(member.path)) errors.push(`Member path ${member.path} is not unique.`);
		paths.add(member.path);
		if (member.kind === 'asset' && !member.hash)
			errors.push(`Asset ${member.path} is missing its hash.`);
		if (member.kind !== 'asset' && member.hash !== undefined)
			errors.push(`Mutable member ${member.path} cannot have an asset hash.`);
		if (id === GAME_METADATA_MEMBER_ID && member.kind !== 'game-metadata')
			errors.push('$metadata must identify game metadata.');
	}
	const names = new Set<string>();
	for (const component of Object.values(project.components)) {
		if (names.has(component.name)) errors.push(`Component name ${component.name} is not unique.`);
		names.add(component.name);
	}
	for (const member of Object.values(project.members)) {
		const classification = classifyProjectFile(member.path);
		if (classification?.componentName && !member.componentId) {
			errors.push(`Component member ${member.path} has no owning component.`);
			continue;
		}
		if (!classification?.componentName && member.componentId !== undefined) {
			errors.push(`Project member ${member.path} cannot belong to a component.`);
			continue;
		}
		if (!member.componentId) continue;
		const component = project.components[member.componentId];
		if (!Object.hasOwn(project.components, member.componentId)) {
			errors.push(`Member ${member.path} references a missing component.`);
			continue;
		}
		if (classification?.componentName !== component.name) {
			errors.push(`Member ${member.path} does not match component ${component.name}.`);
		}
	}
	return errors;
}

export function createAssetVerifier(hashBytes: (bytes: Uint8Array) => Promise<string>) {
	// A changed Automerge document has a new identity, even if its URL is unchanged.
	const hashes = new WeakMap<object, Promise<string>>();
	return async (document: unknown, expected: string, path: string) => {
		if (!isBinaryFileDocument(document)) throw new Error(`Invalid binary asset: ${path}`);
		const hash = hashes.get(document) ?? hashBytes(document.content);
		hashes.set(document, hash);
		if ((await hash) !== expected)
			throw new Error(`Binary asset ${path} failed hash verification.`);
		return document.content;
	};
}
