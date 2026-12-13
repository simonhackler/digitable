import type { Doc, DocHandle, UrlHeads } from '@automerge/automerge-repo';
import { applySvgDocument, applySvgNodes } from './apply';
import { parseSvg, parseSvgAttributeChanges, serializeSvg, type SvgAttributeChange } from './codec';
import { isStoredSvgDocument, readSvgDocument, type StoredSvgDocument } from './storage';

export type SvgDocumentBinding = ReturnType<typeof createSvgDocumentBinding>;

export function createSvgDocumentBinding(handle: DocHandle<StoredSvgDocument>) {
	const initial = handle.doc();
	if (!isStoredSvgDocument(initial))
		throw new Error('The Automerge SVG document has an unsupported format.');

	let current = $state.raw(serializeSvg(readSvgDocument(initial)));
	let revision = $state(0);
	let heads = handle.heads();
	let changing = false;
	let pending: Doc<StoredSvgDocument> | null = null;
	let destroyed = false;

	const changed = ({ doc }: { doc: Doc<StoredSvgDocument> | undefined }) => {
		if (!doc) return;
		heads = handle.heads();
		if (changing) {
			pending = doc;
			return;
		}
		current = serializeSvg(readSvgDocument(doc));
		revision += 1;
	};

	handle.on('change', changed);

	return {
		get current() {
			return current;
		},
		get revision() {
			return revision;
		},
		get heads(): UrlHeads {
			return heads;
		},
		change(source: string, baseHeads: UrlHeads = heads): UrlHeads | null {
			if (destroyed) throw new Error('Cannot change a destroyed SVG document binding.');
			const baseline = handle.view(baseHeads).doc();
			if (!baseline) throw new Error('The SVG edit baseline is unavailable.');
			const before = readSvgDocument(baseline);
			const incoming = parseSvg(source);
			const expected = serializeSvg(incoming);
			pending = null;
			changing = true;
			let changedHeads: UrlHeads | undefined;
			try {
				changedHeads = handle.changeAt(
					baseHeads,
					(document: StoredSvgDocument) => applySvgDocument(document, incoming, before),
					{
						message: 'Edit SVG'
					}
				);
			} finally {
				changing = false;
			}
			heads = handle.heads();
			const merged = serializeSvg(readSvgDocument(pending ?? handle.doc()!));
			pending = null;
			if (merged !== expected) {
				current = merged;
				revision += 1;
			}
			return changedHeads ?? null;
		},
		changeAttributes(
			changes: readonly SvgAttributeChange[],
			baseHeads: UrlHeads = heads
		): UrlHeads | null {
			if (destroyed) throw new Error('Cannot change a destroyed SVG document binding.');
			const baseline = handle.view(baseHeads).doc();
			if (!baseline) throw new Error('The SVG edit baseline is unavailable.');
			const before = readSvgDocument(baseline);
			const incoming = parseSvgAttributeChanges(before, changes);
			pending = null;
			changing = true;
			let changedHeads: UrlHeads | undefined;
			try {
				changedHeads = handle.changeAt(
					baseHeads,
					(document) => applySvgNodes(document, incoming, before.nodes),
					{ message: 'Edit SVG attributes' }
				);
			} finally {
				changing = false;
			}
			heads = handle.heads();
			// The editor already displays its own changes. Only project a concurrent merge back into it.
			if (
				changedHeads &&
				(heads.length !== changedHeads.length || heads.some((head) => !changedHeads.includes(head)))
			) {
				current = serializeSvg(readSvgDocument(pending ?? handle.doc()!));
				revision += 1;
			}
			pending = null;
			return changedHeads ?? null;
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			handle.off('change', changed);
		}
	};
}
