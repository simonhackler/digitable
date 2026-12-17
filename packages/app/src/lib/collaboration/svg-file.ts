import {
	applySvgDocument,
	isStoredSvgDocument,
	parseSvgDocument,
	readSvgDocument,
	serializeSvgDocument,
	storeSvgDocument,
	type SvgDocument,
	type StoredSvgDocument
} from '@svg-table/svgeditor/document';
import type { MemberMaterializer } from './materializer';
import { isTextFileDocument, type TextFileDocument } from './model';
import { textFileMaterializer } from './text-file';

export const svgFileMaterializer: MemberMaterializer<StoredSvgDocument, SvgDocument> = {
	kind: 'component-svg',
	parse(source, context) {
		let index = 0;
		return parseSvgDocument(source, {
			createNodeId: () => `node-${context.hash}-${index++}`
		});
	},
	apply(document, incoming, previous) {
		applySvgDocument(document, incoming, previous && readSvgDocument(previous));
	},
	serialize: (document) => serializeSvgDocument(readSvgDocument(document)),
	isDocument: isStoredSvgDocument
};

/** Old checkpoints retain their text document; new writes use the shared SVG schema. */
export const tableSvgMaterializer: MemberMaterializer<
	StoredSvgDocument | TextFileDocument,
	SvgDocument
> = {
	...svgFileMaterializer,
	kind: 'table-setup',
	isDocument: (value): value is StoredSvgDocument | TextFileDocument =>
		isStoredSvgDocument(value) || isTextFileDocument(value),
	serialize(document) {
		return isTextFileDocument(document)
			? textFileMaterializer('table-setup').serialize(document)
			: svgFileMaterializer.serialize(document);
	},
	apply(document, incoming, previous) {
		if (isTextFileDocument(document)) {
			Reflect.deleteProperty(document, 'content');
			Object.assign(document, storeSvgDocument(incoming));
			return;
		}
		svgFileMaterializer.apply(
			document,
			incoming,
			isTextFileDocument(previous) ? undefined : previous
		);
	}
};
