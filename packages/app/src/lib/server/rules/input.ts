import { DOMParser } from '@xmldom/xmldom';
import { publicationLimits, PublicationTooLarge } from '@digitable/project';
import { publicationSnapshot } from '$lib/collaboration/publication';
import { rulesInputs } from '$lib/playtests/rules-publication';

export type PublicationInput = ReturnType<typeof rulesInputs>['input'];

// Only verified checkpoint files reach this boundary. No working-tree reads,
// project imports, layout engine, or raster decoding in the application server.
export async function materialize(
	projectName: string,
	files: Array<{ path: string; contentBase64: string }>
) {
	if (!projectName.trim()) throw new Error('Missing project name.');
	// The private archive contains structured documents, not raw files. The
	// export service charges the serialized inputs separately before archiving.
	if (
		files.length > 513 ||
		files.reduce((total, file) => total + Buffer.byteLength(file.contentBase64, 'base64'), 0) >
			publicationLimits.files
	)
		throw new PublicationTooLarge('The checkpoint exceeds the publication limits.');
	const snapshot = publicationSnapshot(files);
	const invalid = () => {
		throw new Error('Invalid checkpoint SVG.');
	};
	const parser = new DOMParser({
		errorHandler: { warning: invalid, error: invalid, fatalError: invalid }
	});
	return rulesInputs(snapshot, (source) => {
		const root = parser.parseFromString(source, 'image/svg+xml').documentElement;
		if (root?.tagName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') invalid();
		return root;
	}).input;
}
