import { updateText } from '@automerge/automerge-repo';
import type { MemberMaterializer } from './materializer';
import { isTextFileDocument, type TextFileDocument } from './model';
import { parseFeedbackRegistry } from './document-schemas';

export function textFileMaterializer(
	kind: 'feedback-registry' | 'feedback-markdown' | 'code-flow'
): MemberMaterializer<TextFileDocument> {
	function validate(source: string) {
		if (kind === 'feedback-registry') parseFeedbackRegistry(source);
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
