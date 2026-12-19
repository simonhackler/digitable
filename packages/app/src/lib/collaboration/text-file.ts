import { updateText } from '@automerge/automerge-repo';
import type { MemberMaterializer } from './materializer';
import { isTextFileDocument, type ProjectMemberKind, type TextFileDocument } from './model';
import { parseFeedbackRegistry } from './document-schemas';

export function textFileMaterializer(
	kind: Exclude<ProjectMemberKind, 'game-metadata' | 'component-data' | 'asset'>
): MemberMaterializer<TextFileDocument> {
	function validate(source: string) {
		if (kind === 'feedback-registry') parseFeedbackRegistry(source);
		if (kind === 'table-setup') {
			const xml = new DOMParser().parseFromString(source, 'image/svg+xml');
			if (xml.getElementsByTagName('parsererror').length || xml.documentElement.localName !== 'svg')
				throw new Error('setup/table.svg must contain valid SVG XML.');
		}
	}
	return {
		kind,
		parse: (source) => {
			validate(source);
			return { type: 'text-file', schemaVersion: 1, content: source };
		},
		apply(document, incoming) {
			if (document.content !== incoming.content)
				updateText(document, ['content'], incoming.content);
		},
		serialize: (document) => {
			validate(document.content);
			return document.content;
		},
		isDocument: isTextFileDocument
	};
}
