import {
	applySvgDocument,
	isSvgDocument,
	parseSvgDocument,
	serializeSvgDocument,
	type SvgDocument
} from '@svg-table/svgeditor';
import type { MemberMaterializer } from './materializer';
import { isTextFileDocument, type TextFileDocument } from './model';
import { textFileMaterializer } from './text-file';

export const svgFileMaterializer: MemberMaterializer<SvgDocument> = {
	kind: 'component-svg',
	parse(source, context) {
		let index = 0;
		return parseSvgDocument(source, {
			createNodeId: () => `node-${context.hash}-${index++}`
		});
	},
	apply: applySvgDocument,
	serialize: serializeSvgDocument,
	isDocument: isSvgDocument
};

/** Old checkpoints retain their text document; new writes use the shared SVG schema. */
export const tableSvgMaterializer: MemberMaterializer<SvgDocument | TextFileDocument, SvgDocument> =
	{
		...svgFileMaterializer,
		kind: 'table-setup',
		isDocument: (value): value is SvgDocument | TextFileDocument =>
			isSvgDocument(value) || isTextFileDocument(value),
		serialize(document) {
			return isTextFileDocument(document)
				? textFileMaterializer('table-setup').serialize(document)
				: svgFileMaterializer.serialize(document);
		},
		apply(document, incoming) {
			if (isTextFileDocument(document)) {
				Reflect.deleteProperty(document, 'content');
				Object.assign(document, incoming);
				return;
			}
			svgFileMaterializer.apply(document, incoming);
		}
	};
