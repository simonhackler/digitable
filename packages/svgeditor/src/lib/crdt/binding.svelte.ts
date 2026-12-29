import type { DocHandle, UrlHeads } from '@automerge/automerge-repo';
import { applySvgDocument, applySvgNodes } from './apply';
import { parseSvg, parseSvgAttributeChanges, serializeSvg, type SvgAttributeChange } from './codec';
import { isStoredSvgDocument, readSvgDocument, type StoredSvgDocument } from './storage';

export type SvgDocumentBinding = ReturnType<typeof createSvgDocumentBinding>;

const sameHeads = (left: UrlHeads, right: UrlHeads) =>
	left.length === right.length && left.every((head) => right.includes(head));

export function createSvgDocumentBinding(handle: DocHandle<StoredSvgDocument>) {
	const initial = handle.doc();
	if (!isStoredSvgDocument(initial))
		throw new Error('The Automerge SVG document has an unsupported format.');

	let snapshot = $state.raw(initial);
	let revision = $state(0);
	let heads = handle.heads();
	let changing = false;
	let destroyed = false;

	const changed = ({ doc }: { doc: StoredSvgDocument | undefined }) => {
		if (!doc) return;
		snapshot = doc;
		heads = handle.heads();
		// Local changes are already visible on the canvas, but new readers need the latest snapshot.
		if (!changing) revision += 1;
	};

	handle.on('change', changed);

	const baseline = (baseHeads: UrlHeads) => {
		if (destroyed) throw new Error('Cannot change a destroyed SVG document binding.');
		// Reuse the live, decoded snapshot unless another peer edited during this interaction.
		const document = sameHeads(heads, baseHeads) ? handle.doc() : handle.view(baseHeads).doc();
		if (!document) throw new Error('The SVG edit baseline is unavailable.');
		return readSvgDocument(document);
	};

	const commit = (
		baseHeads: UrlHeads,
		apply: (document: StoredSvgDocument) => void,
		message: string
	) => {
		changing = true;
		let result: Promise<UrlHeads | undefined>;
		try {
			result = handle.changeAt(baseHeads, apply, { message });
		} finally {
			changing = false;
		}
		// Events still fire synchronously. Don't suppress remote edits while the
		// local write is in flight, or compare its result to a later gesture.
		const committed = handle.heads();
		return result.then((saved) => {
			if (saved && !sameHeads(committed, saved) && !destroyed) revision += 1;
			return saved ?? null;
		});
	};

	return {
		get current() {
			// The codec caches by immutable snapshot, independently of any mounted view.
			return serializeSvg(readSvgDocument(snapshot));
		},
		get revision() {
			return revision;
		},
		get heads(): UrlHeads {
			return heads;
		},
		change(source: string, baseHeads: UrlHeads = heads) {
			const before = baseline(baseHeads);
			const incoming = parseSvg(source);
			return commit(
				baseHeads,
				(document) => applySvgDocument(document, incoming, before),
				'Edit SVG'
			);
		},
		changeAttributes(changes: readonly SvgAttributeChange[], baseHeads: UrlHeads = heads) {
			const before = baseline(baseHeads);
			const incoming = parseSvgAttributeChanges(before, changes);
			return commit(
				baseHeads,
				(document) => applySvgNodes(document, incoming, before.nodes),
				'Edit SVG attributes'
			);
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			handle.off('change', changed);
		}
	};
}
