import {
	applySvgDocument,
	isStoredSvgDocument,
	parseSvgDocument,
	readSvgDocument,
	serializeSvgDocument,
	type SvgDocument,
	type StoredSvgDocument
} from '@svg-table/svgeditor/document';
import type { MemberMaterializer } from './materializer';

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

export const tableSvgMaterializer: typeof svgFileMaterializer = {
	...svgFileMaterializer,
	kind: 'table-setup'
};
