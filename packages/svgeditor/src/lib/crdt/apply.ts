import { updateText } from '@automerge/automerge-repo';
import { isImmutableString } from '@automerge/automerge';
import { isVec2, type NodeId, type SvgDocument, type SvgNode } from './model';
import { storeSvgNode, storeSvgValue, type StoredSvgDocument } from './storage';

type MutableRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is MutableRecord =>
	typeof value === 'object' && value !== null && !Array.isArray(value) && !isImmutableString(value);

// Automerge enumerates map keys in a different order than the SVG parser.
const sameValue = (left: unknown, right: unknown): boolean => {
	if (left === right) return true;
	if (Array.isArray(left))
		return (
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, index) => sameValue(item, right[index]))
		);
	if (isImmutableString(left)) return left.toString() === right;
	if (!isRecord(left) || !isRecord(right)) return false;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
	);
};

const isPaint = (value: unknown): boolean =>
	isRecord(value) && ['none', 'color', 'resource', 'raw'].includes(value.kind as string);

const isImageSource = (value: unknown): boolean =>
	isRecord(value) &&
	['url', 'data', 'raw'].includes(value.kind as string) &&
	(value.attribute === 'href' || value.attribute === 'xlink:href');

const isAtomic = (value: unknown): boolean =>
	Array.isArray(value) || isVec2(value) || isPaint(value) || isImageSource(value);

const reconcileSequence = (
	target: MutableRecord,
	incoming: MutableRecord,
	previous?: MutableRecord
): void => {
	for (const [id, value] of Object.entries(incoming)) {
		const before = previous?.[id];
		if (previous && sameValue(before, value)) continue;
		const current = target[id];
		if (isRecord(current) && isRecord(value)) {
			reconcileRecord(current, value, isRecord(before) ? before : undefined);
			continue;
		}
		target[id] = storeSvgValue(value);
	}
	for (const id of Object.keys(previous ?? target)) {
		if (id in incoming) continue;
		const value = target[id];
		if (isRecord(value) && value.deleted !== true) value.deleted = true;
	}
};

const reconcileRecord = (
	target: MutableRecord,
	incoming: MutableRecord,
	previous?: MutableRecord,
	node?: { document: StoredSvgDocument; id: NodeId }
): void => {
	for (const key of Object.keys(previous ?? target)) if (!(key in incoming)) delete target[key];
	for (const [key, value] of Object.entries(incoming)) {
		const before = previous?.[key];
		if (previous && sameValue(before, value)) continue;
		const current = target[key];
		if (node && key === 'text' && typeof value === 'string') {
			if (typeof current !== 'string') target.text = value;
			else if (current !== value) updateText(node.document, ['nodes', node.id, 'text'], value);
			continue;
		}
		if (key !== 'placement' && !isAtomic(value) && isRecord(current) && isRecord(value)) {
			const reconcile =
				key === 'commands' || key === 'points' ? reconcileSequence : reconcileRecord;
			reconcile(current, value, isRecord(before) ? before : undefined);
			continue;
		}
		if (!sameValue(current, value)) target[key] = storeSvgValue(value);
	}
};

/** Reconcile only the supplied nodes; do not tombstone other nodes or touch resources. */
export const applySvgNodes = (
	document: StoredSvgDocument,
	incoming: Record<NodeId, SvgNode>,
	previous?: Record<NodeId, SvgNode>
): void => {
	for (const [rawId, node] of Object.entries(incoming)) {
		const id = rawId as NodeId;
		if (previous?.[id] && sameValue(previous[id], node)) continue;
		const current = document.nodes[id];
		if (!current) {
			document.nodes[id] = storeSvgNode(node);
			continue;
		}
		reconcileRecord(current, node, previous?.[id], { document, id });
	}
};

/** Applies parsed state to an Automerge change draft without replacing existing node objects. */
export const applySvgDocument = (
	document: StoredSvgDocument,
	incoming: SvgDocument,
	previous?: SvgDocument
): void => {
	if (document.schemaVersion !== incoming.schemaVersion)
		document.schemaVersion = incoming.schemaVersion;
	if (!sameValue(document.rootId, incoming.rootId))
		document.rootId = storeSvgValue(incoming.rootId) as StoredSvgDocument['rootId'];

	applySvgNodes(document, incoming.nodes, previous?.nodes);
	for (const rawId of Object.keys(previous?.nodes ?? document.nodes)) {
		const id = rawId as NodeId;
		if (!(id in incoming.nodes) && !document.nodes[id].meta.deleted)
			document.nodes[id].meta.deleted = true;
	}

	if (!previous || !sameValue(previous.resources, incoming.resources))
		reconcileRecord(document.resources, incoming.resources, previous?.resources);
};
