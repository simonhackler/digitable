import type { BuilderNode, BuilderNodeKind, BuilderProject } from './types';

export function createDefaultProject(): BuilderProject {
	return {
		schemaVersion: 1,
		name: 'Untitled game',
		description: '',
		nodes: [
			{
				id: 'game',
				kind: 'game',
				label: 'Game',
				description: '',
				position: { x: 0, y: 0 }
			}
		],
		edges: []
	};
}

export function findNode(project: BuilderProject, nodeId: string) {
	return project.nodes.find((node) => node.id === nodeId);
}

export function phaseTurn(project: BuilderProject, phaseId: string) {
	return project.nodes.find((node) => node.kind === 'turn' && node.parentId === phaseId);
}

export function owningNode(
	project: BuilderProject,
	nodeId: string,
	kind: BuilderNodeKind
): BuilderNode | undefined {
	let node = findNode(project, nodeId);
	const visited = new Set<string>();
	while (node && !visited.has(node.id)) {
		if (node.kind === kind) return node;
		if (kind === 'turn' && node.kind === 'phase') return phaseTurn(project, node.id);
		visited.add(node.id);
		node = node.parentId ? findNode(project, node.parentId) : undefined;
	}
}
