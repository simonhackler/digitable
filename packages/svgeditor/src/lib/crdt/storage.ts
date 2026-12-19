import { ImmutableString, isAutomerge, isImmutableString } from '@automerge/automerge';
import {
	cacheSvgDocument,
	isSvgDocument,
	validateSvgDocument,
	type NodeId,
	type SvgDocument,
	type SvgNode
} from './model';

type Stored<Value> = Value extends string
	? Value | ImmutableString
	: Value extends object
		? { [Key in keyof Value]: Stored<Value[Key]> }
		: Value;

export type StoredSvgNode = SvgNode extends infer Node
	? Node extends SvgNode
		? { [Key in keyof Node]: Key extends 'text' ? Node[Key] : Stored<Node[Key]> }
		: never
	: never;

/** Legacy text-backed opaque values and scalar-backed values may coexist. */
export type StoredSvgDocument = Omit<Stored<SvgDocument>, 'nodes'> & {
	nodes: Record<NodeId, StoredSvgNode>;
};

const snapshots = new WeakMap<object, SvgDocument>();
const values = new WeakMap<object, unknown>();

// Automerge snapshots are immutable by contract but are not frozen by default.
// Its change proxies must never enter an identity cache: their heads do not advance until commit.
const isSnapshot = (value: object): boolean =>
	isAutomerge(value) && !Reflect.get(value, Symbol.for('_am_isProxy'));

const decode = (value: unknown, immutable = false): unknown => {
	if (typeof value !== 'object' || value === null) return value;
	// Automerge list proxies also pass isImmutableString during a change.
	if (!Array.isArray(value) && isImmutableString(value)) return value.toString();
	if (immutable && values.has(value)) return values.get(value);
	const result = Array.isArray(value)
		? value.map((entry) => decode(entry, immutable))
		: Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, decode(entry, immutable)])
			);
	if (immutable) values.set(value, result);
	return result;
};

/** Clone a value for opaque storage, including strings nested in arrays. */
export const storeSvgValue = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(storeSvgValue);
	if (isImmutableString(value)) return new ImmutableString(value.toString());
	if (typeof value === 'string') return new ImmutableString(value);
	if (typeof value !== 'object' || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, storeSvgValue(entry)])
	);
};

export const storeSvgNode = (node: SvgNode): StoredSvgNode =>
	Object.fromEntries(
		Object.entries(node).map(([key, value]) => [key, key === 'text' ? value : storeSvgValue(value)])
	) as StoredSvgNode;

/** Only direct node text remains Automerge's editable CRDT text. */
export const storeSvgDocument = (document: SvgDocument): StoredSvgDocument => ({
	schemaVersion: document.schemaVersion,
	rootId: new ImmutableString(document.rootId),
	nodes: Object.fromEntries(
		Object.entries(document.nodes).map(([id, node]) => [id, storeSvgNode(node)])
	),
	resources: storeSvgValue(document.resources) as StoredSvgDocument['resources']
});

/** Return a detached plain-string view; never migrate or modify the source. */
export const readSvgDocument = (document: StoredSvgDocument): SvgDocument => {
	const immutable = isSnapshot(document);
	const cached = immutable ? snapshots.get(document) : undefined;
	if (cached) return cached;
	const view = decode(document, immutable);
	validateSvgDocument(view);
	if (immutable) {
		cacheSvgDocument(view);
		snapshots.set(document, view);
	}
	return view;
};

export const isStoredSvgDocument = (value: unknown): value is StoredSvgDocument => {
	if (typeof value !== 'object' || value === null || !('nodes' in value)) return false;
	if (snapshots.has(value)) return true;
	if (typeof value.nodes !== 'object' || value.nodes === null || Array.isArray(value.nodes))
		return false;
	for (const node of Object.values(value.nodes)) {
		if (typeof node !== 'object' || node === null) return false;
		if ('text' in node && typeof node.text !== 'string') return false;
	}
	const immutable = isSnapshot(value);
	const view = decode(value, immutable);
	if (!isSvgDocument(view)) return false;
	if (immutable) snapshots.set(value, cacheSvgDocument(view));
	return true;
};
