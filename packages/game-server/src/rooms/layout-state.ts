import { isFiniteCoordinate } from '@svg-table/table/freeform';
import {
	type InitLayoutNodePayload,
	type InitGamePayload,
	type InitTableItemPayload,
	type LayoutMode,
	type LayoutNodeKind
} from '../sync/schema/MyRoomState';

export { isFiniteCoordinate };

const layoutNodeKinds = new Set<LayoutNodeKind>([
	'table',
	'slot',
	'hand',
	'component',
	'stack',
	'group'
]);
const layoutModes = new Set<LayoutMode>(['free', 'horizontal-flex', 'grid', 'stack', 'hand']);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== '';
}

function isLayoutNodeKind(value: unknown): value is LayoutNodeKind {
	return typeof value === 'string' && layoutNodeKinds.has(value as LayoutNodeKind);
}

function isLayoutMode(value: unknown): value is LayoutMode {
	return typeof value === 'string' && layoutModes.has(value as LayoutMode);
}

function validateInitLayoutNodes(
	layoutNodes: unknown
): layoutNodes is InitLayoutNodePayload[] | undefined {
	if (layoutNodes === undefined) return true;
	if (!Array.isArray(layoutNodes)) return false;

	const layoutNodeIds = new Set<string>();
	for (const node of layoutNodes) {
		if (!isRecord(node)) return false;
		if (!isNonEmptyString(node.id) || layoutNodeIds.has(node.id)) return false;
		if (!isLayoutNodeKind(node.kind)) return false;
		if (!isFiniteCoordinate(node.x) || !isFiniteCoordinate(node.y)) return false;
		if (node.parentId !== undefined && typeof node.parentId !== 'string') return false;
		if (node.componentId !== undefined && typeof node.componentId !== 'string') return false;
		if (node.width !== undefined && !isFiniteCoordinate(node.width)) return false;
		if (node.height !== undefined && !isFiniteCoordinate(node.height)) return false;
		if (node.rotation !== undefined && !isFiniteCoordinate(node.rotation)) return false;
		if (node.visible !== undefined && typeof node.visible !== 'boolean') return false;
		if (node.locked !== undefined && typeof node.locked !== 'boolean') return false;
		if (node.layout !== undefined) {
			if (!isRecord(node.layout)) return false;
			if (node.layout.mode !== undefined && !isLayoutMode(node.layout.mode)) return false;
			if (
				node.layout.maxChildren !== undefined &&
				(!Number.isInteger(node.layout.maxChildren) || (node.layout.maxChildren as number) < 0)
			)
				return false;
			if (
				node.layout.acceptedDeckNames !== undefined &&
				(!Array.isArray(node.layout.acceptedDeckNames) ||
					!node.layout.acceptedDeckNames.every(isNonEmptyString))
			)
				return false;
			if (
				node.layout.acceptedCardIds !== undefined &&
				(!Array.isArray(node.layout.acceptedCardIds) ||
					!node.layout.acceptedCardIds.every(isNonEmptyString))
			)
				return false;
		}
		layoutNodeIds.add(node.id);
	}

	const parents = new Map(layoutNodes.map((node) => [node.id, node.parentId]));
	const kinds = new Map(layoutNodes.map((node) => [node.id, node.kind]));
	for (const node of layoutNodes) {
		if (!isRecord(node)) return false;
		const parentId = node.parentId;
		if (typeof parentId === 'string' && parentId !== '' && !layoutNodeIds.has(parentId))
			return false;
		// Hidden card dimensions may be authored underneath their stack.
		if (kinds.get(parentId) === 'stack' && node.kind !== 'component') return false;
		if (kinds.get(parentId) === 'component') return false;
		const visited = new Set<string>([node.id as string]);
		let ancestor = parentId;
		while (typeof ancestor === 'string' && ancestor !== '') {
			if (visited.has(ancestor)) return false;
			visited.add(ancestor);
			ancestor = parents.get(ancestor);
		}
	}

	return true;
}

function validateInitTableItems(
	tableItems: unknown,
	layoutNodes: InitLayoutNodePayload[] | undefined
): tableItems is InitTableItemPayload[] | undefined {
	if (tableItems === undefined) return true;
	if (!Array.isArray(tableItems)) return false;

	const componentIds = new Set<string>();
	const stackIds = new Set<string>();
	const emptyStacks = new Set<string>();
	const positions = new Map((layoutNodes ?? []).map((node) => [node.id, node]));
	for (const item of tableItems) {
		if (!isRecord(item)) return false;
		if (item.type !== 'card' && item.type !== 'stack') return false;
		if (typeof item.id !== 'string' || item.id.trim() === '') return false;
		if (stackIds.has(item.id)) return false;
		stackIds.add(item.id);
		if (!isFiniteCoordinate(item.x) || !isFiniteCoordinate(item.y)) return false;
		if (item.parentId !== undefined) {
			if (typeof item.parentId !== 'string') return false;
			const parent = positions.get(item.parentId);
			if (!parent || parent.kind === 'component' || parent.kind === 'stack') return false;
		}
		if (item.componentName !== undefined && typeof item.componentName !== 'string') return false;
		if (!Array.isArray(item.componentIds)) return false;
		if (item.empty !== undefined && (item.type !== 'stack' || typeof item.empty !== 'boolean'))
			return false;
		if (item.empty === true) {
			if (item.componentIds.length) return false;
			emptyStacks.add(item.id);
		} else if (!item.componentIds.length) return false;
		if (item.type === 'card' && item.componentIds.length !== 1) return false;
		if (item.type === 'card' && item.id !== item.componentIds[0]) return false;
		const position = positions.get(item.id);
		if (
			position &&
			(position.kind !== (item.type === 'card' ? 'component' : 'stack') ||
				(position.componentId && position.componentId !== item.id))
		)
			return false;
		for (const componentId of item.componentIds) {
			if (typeof componentId !== 'string' || componentId.trim() === '') return false;
			if (componentIds.has(componentId)) return false;
			const position = positions.get(componentId);
			if (
				position &&
				(position.kind !== 'component' ||
					(position.componentId && position.componentId !== componentId))
			)
				return false;
			componentIds.add(componentId);
		}
	}
	for (const item of tableItems) {
		if (item.type === 'stack' && componentIds.has(item.id)) return false;
	}
	// Layout-only children would otherwise populate an explicitly empty stack.
	for (const node of positions.values()) {
		if (node.parentId && emptyStacks.has(node.parentId)) return false;
	}

	return true;
}

export function validateGameInitializationPayload(payload: unknown): payload is InitGamePayload {
	if (!isRecord(payload)) return false;
	const layoutNodes = payload.layoutNodes;
	if (!validateInitLayoutNodes(layoutNodes)) return false;
	if (!validateInitTableItems(payload.tableItems, layoutNodes)) return false;
	if (payload.stacks !== undefined) {
		if (payload.tableItems !== undefined || !Array.isArray(payload.stacks)) return false;
		const ids = new Set<string>();
		for (const stack of payload.stacks) {
			if (!isRecord(stack) || !Array.isArray(stack.componentIds) || !stack.componentIds.length)
				return false;
			for (const id of stack.componentIds) {
				if (
					!isNonEmptyString(id) ||
					ids.has(id) ||
					layoutNodes?.some((node) => node.id === id && node.kind !== 'component')
				)
					return false;
				ids.add(id);
			}
		}
	}
	return true;
}
