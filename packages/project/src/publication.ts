import type { AutomergeUrl, DocHandle } from '@automerge/automerge-repo';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { readSvgDocument } from '@svg-table/svgeditor/document';
import { componentDataMaterializer } from './component-data';
import { gameMetadataMaterializer } from './game-metadata';
import {
	isBinaryFileDocument,
	isMarkdownFileDocument,
	isTextFileDocument,
	type ProjectDocument,
	type ProjectMemberDocument
} from './model';
import {
	checkConflicts,
	projectNamespace,
	PublicationTooLarge,
	SyncPending,
	verifyInventory,
	type PublicationPin
} from './pin';
import { createAssetVerifier } from './structure';
import { svgFileMaterializer } from './svg-file';

const encode = new TextEncoder();
const MiB = 1024 * 1024;
// Print originals live in the private checkpoint, not in the 8 MiB WebP
// upload. Budget separately for structured files, base64 transport and the
// compiled table and build inputs stored alongside the private archive.
export const publicationLimits = {
	images: 32 * MiB,
	files: 38 * MiB,
	wire: 52 * MiB,
	archive: 64 * MiB
};
const verifyAsset = createAssetVerifier(async (bytes) => bytesToHex(blake3(bytes)));
type Member = PublicationPin['members'][number];

export type PublicationFile = { path: string; contentBase64: string };
export type PublicationSource = {
	pin: PublicationPin;
	components: ProjectDocument['components'];
	documents: Map<string, ProjectMemberDocument>;
};

function validateMember(
	member: Member,
	document: unknown
): asserts document is ProjectMemberDocument {
	switch (member.kind) {
		case 'game-metadata':
			if (gameMetadataMaterializer.isDocument(document)) return;
			break;
		case 'component-data':
			if (componentDataMaterializer.isDocument(document)) return;
			break;
		case 'table-setup':
		case 'component-svg':
			if (svgFileMaterializer.isDocument(document)) return;
			break;
		case 'asset':
			if (isBinaryFileDocument(document)) return;
			break;
		case 'rules':
			if (isMarkdownFileDocument(document)) return;
			break;
		default:
			if (isTextFileDocument(document)) return;
	}
	throw new Error(`Unsupported document at ${member.path}.`);
}

function publicationBudget() {
	const remaining = { metadata: 64 * 1024, sources: 2 * MiB, table: 2 * MiB };
	let images = 0;
	return (member: Member, document: ProjectMemberDocument) => {
		if (isBinaryFileDocument(document)) {
			images += document.content.byteLength;
			if (images > publicationLimits.images)
				throw new PublicationTooLarge(
					`Referenced source images exceed ${publicationLimits.images / MiB} MiB in total. Reduce their combined size before publishing.`
				);
		} else if (gameMetadataMaterializer.isDocument(document)) {
			remaining.metadata -= encode.encode(gameMetadataMaterializer.serialize(document)).length;
		} else if (componentDataMaterializer.isDocument(document)) {
			if (Object.keys(document.columns).length * Object.keys(document.rows).length > 100_000)
				throw new PublicationTooLarge('Too many component cells.');
			remaining.table -= encode.encode(componentDataMaterializer.serialize(document)).length;
		} else if (svgFileMaterializer.isDocument(document)) {
			remaining.table -= encode.encode(svgFileMaterializer.serialize(document)).length;
		} else if (member.kind === 'code-flow' && isTextFileDocument(document)) {
			remaining.sources -= encode.encode(document.content).length;
		}
		if (Object.values(remaining).some((value) => value < 0))
			throw new PublicationTooLarge(`Publication input exceeds its byte limit: ${member.path}.`);
	};
}

function included(member: Member) {
	return (
		member.kind !== 'rules' &&
		member.kind !== 'feedback-markdown' &&
		member.kind !== 'feedback-registry'
	);
}

// Match the editor's project image references. Spreadsheet cells replace
// template hrefs at render time; collect candidates without executing a renderer.
function referencedAssets(documents: PublicationSource['documents']) {
	const paths = new Set<string>();
	function reference(value: string) {
		const path = value.trim().split(/[?#]/, 1)[0];
		if (!path || /^(data|blob|https?|file):/i.test(path)) return;
		const marker = path.lastIndexOf('/assets/');
		const local =
			marker >= 0
				? path.slice(marker + '/assets/'.length)
				: path
						.replace(/^(\.\.\/)+/, '')
						.replace(/^\/+/, '')
						.replace(/^assets\//, '');
		paths.add(`assets/${local}`);
	}
	for (const document of documents.values()) {
		if (componentDataMaterializer.isDocument(document)) {
			for (const row of Object.values(document.rows)) {
				for (const cell of Object.values(row.cells)) reference(cell);
			}
		}
		if (svgFileMaterializer.isDocument(document)) {
			for (const node of Object.values(readSvgDocument(document).nodes)) {
				if (node.kind === 'image' && !node.meta.deleted && node.source)
					reference(node.source.value);
			}
		}
	}
	return paths;
}

/** Callers supply either the local repo or a fresh, networkless view of durable storage. */
export async function resolvePublication(
	pin: PublicationPin,
	find: (url: AutomergeUrl) => Promise<DocHandle<unknown>>
): Promise<PublicationSource> {
	const budget = { left: 250_000 };
	const charge = publicationBudget();
	async function read(url: AutomergeUrl, heads: Member['heads'], path: string) {
		if (projectNamespace(url) !== pin.projectId) throw new Error('Foreign project document.');
		const handle = await find(url);
		if (!handle.hasHeads(heads)) throw new SyncPending(path);
		const document = handle.view(heads).doc();
		if (!document || typeof document !== 'object') throw new SyncPending(path);
		checkConflicts(document, budget);
		return document;
	}
	const root = (await read(pin.rootUrl, pin.rootHeads, 'root')) as ProjectDocument;
	verifyInventory(pin, root);
	const documents = new Map<string, ProjectMemberDocument>();
	async function resolve(members: Member[], assets?: Set<string>) {
		for (let start = 0; start < members.length; start += 4) {
			await Promise.all(
				members.slice(start, start + 4).map(async (member) => {
					const document = await read(member.url, member.heads, member.path);
					validateMember(member, document);
					if (!included(member)) return;
					if (assets) {
						await verifyAsset(document, member.hash!, member.path);
						if (!assets.has(member.path)) return;
					}
					charge(member, document);
					documents.set(member.id, document);
				})
			);
		}
	}
	await resolve(pin.members.filter((member) => member.kind !== 'asset'));
	await resolve(
		pin.members.filter((member) => member.kind === 'asset'),
		referencedAssets(documents)
	);
	return { pin, components: root.components, documents };
}

// Private snapshot v1: normalized documents rather than Automerge change logs.
// In particular retain row/column and SVG node IDs without parsing SVG on the server.
const indexPath = '.digitable-publication.json';
export function archivePublication(
	source: PublicationSource,
	base64: (bytes: Uint8Array) => string
) {
	const files: PublicationFile[] = [];
	let remaining = publicationLimits.files;
	function add(path: string, bytes: Uint8Array) {
		remaining -= bytes.byteLength;
		if (remaining < 0) throw new PublicationTooLarge('Source archive is too large.');
		files.push({ path, contentBase64: base64(bytes) });
	}
	add(indexPath, encode.encode(JSON.stringify({ pin: source.pin, components: source.components })));
	for (const member of source.pin.members.filter(included)) {
		const document = source.documents.get(member.id);
		if (!document) continue;
		if (isBinaryFileDocument(document)) {
			add(member.path, document.content);
			continue;
		}
		const plain = svgFileMaterializer.isDocument(document) ? readSvgDocument(document) : document;
		add(member.path, encode.encode(JSON.stringify(plain)));
	}
	return files;
}

export function restorePublication(files: readonly PublicationFile[]): PublicationSource {
	const entries = new Map(files.map((file) => [file.path, file.contentBase64]));
	if (entries.size !== files.length) throw new Error('Duplicate archived path.');
	const decoder = new TextDecoder('utf-8', { fatal: true });
	function read(path: string) {
		const content = entries.get(path);
		if (content === undefined) throw new Error(`Missing archived file: ${path}.`);
		entries.delete(path);
		const decoded = atob(content);
		const bytes = new Uint8Array(decoded.length);
		for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
		return bytes;
	}
	const { pin, components } = JSON.parse(decoder.decode(read(indexPath))) as Omit<
		PublicationSource,
		'documents'
	>;
	if (pin.version !== 1) throw new Error('Unsupported source archive.');
	verifyInventory(pin, {
		type: 'digitable-project',
		schemaVersion: 2,
		components,
		members: Object.fromEntries(pin.members.map((member) => [member.id, member]))
	});
	const documents = new Map<string, ProjectMemberDocument>();
	for (const member of pin.members.filter(included)) {
		if (member.kind === 'asset') continue;
		const document: unknown = JSON.parse(decoder.decode(read(member.path)));
		validateMember(member, document);
		documents.set(member.id, document);
	}
	const assets = referencedAssets(documents);
	for (const member of pin.members) {
		if (member.kind !== 'asset' || !assets.has(member.path)) continue;
		const content = read(member.path);
		if (bytesToHex(blake3(content)) !== member.hash) throw new Error('Invalid archived asset.');
		documents.set(member.id, { type: 'binary-file', schemaVersion: 1, content });
	}
	if (entries.size) throw new Error('Unexpected archived files.');
	return { pin, components, documents };
}
