import {
	decodeHeads,
	getConflicts,
	getObjectId,
	isImmutableString,
	parseAutomergeUrl,
	stringifyAutomergeUrl,
	type AutomergeUrl,
	type UrlHeads
} from '@automerge/automerge-repo';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
	isProjectBranch,
	isProjectCheckpoint,
	isProjectDocument,
	type ProjectCheckpoint,
	type ProjectDocument,
	type ProjectHistoryDocument
} from './model';
import { isCheckpointId, isProjectId, isPublicationDigest } from './identifiers';
import { validateProjectStructure } from './structure';

export class PublicationTooLarge extends Error {}
export class SyncPending extends Error {}

export function projectNamespace(url: AutomergeUrl) {
	if (typeof url !== 'string' || url.length > 64) throw new Error('Invalid document URL.');
	const parsed = parseAutomergeUrl(url);
	if (stringifyAutomergeUrl(parsed.documentId) !== url)
		throw new Error('Expected a base document URL.');
	return bytesToHex(parsed.binaryDocumentId.subarray(0, 16));
}

function heads(values: UrlHeads): UrlHeads {
	if (
		!values.length ||
		values.length > 32 ||
		new Set(values).size !== values.length ||
		values.some((value) => value.length > 50) ||
		decodeHeads(values).some((value) => value.length !== 64)
	)
		throw new Error('Invalid checkpoint heads.');
	return [...values].sort() as UrlHeads;
}

function checkKey(record: object, key: string | number) {
	if (getObjectId(record) && getConflicts(record, key))
		throw new Error('Resolve conflicting edits before publishing.');
}

// Inspect the selected subtrees, never the entire (potentially large) history.
export function checkConflicts(value: object, budget = { left: 200_000 }, depth = 0) {
	if (depth > 64) throw new PublicationTooLarge('Project nesting limit exceeded.');
	if (value instanceof Uint8Array || isImmutableString(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		if (--budget.left < 0) throw new PublicationTooLarge('Project structure limit exceeded.');
		checkKey(value, Array.isArray(value) ? Number(key) : key);
		if (entry && typeof entry === 'object') checkConflicts(entry, budget, depth + 1);
	}
}

function validId(value: string) {
	return /^[a-zA-Z0-9_$-]{1,128}$/.test(value) && !Object.hasOwn(Object.prototype, value);
}

function validPath(path: string) {
	return (
		path.length <= 512 &&
		path === path.normalize('NFC') &&
		!/[\\?#]/.test(path) &&
		!Array.from(path).some((char) => char.charCodeAt(0) < 32) &&
		path.split('/').every((part) => part && !part.startsWith('.') && part === part.trim())
	);
}

/** Protocol v1 uses UTF-8 JSON with fixed field order, ordinal IDs and sorted head sets. */
export function publicationPin(
	projectId: string,
	historyUrl: AutomergeUrl,
	checkpoint: ProjectCheckpoint
) {
	if (
		!isProjectId(projectId) ||
		projectNamespace(historyUrl) !== projectId ||
		projectNamespace(checkpoint.rootUrl) !== projectId ||
		!isCheckpointId(checkpoint.id) ||
		!validId(checkpoint.branchId)
	)
		throw new Error('Invalid checkpoint identity.');
	const ids = Object.keys(checkpoint.members);
	if (ids.length > 512) throw new PublicationTooLarge('Too many project members.');
	const members = ids.sort().map((id) => {
		const member = checkpoint.members[id];
		if (
			!validId(id) ||
			!validPath(member.path) ||
			projectNamespace(member.url) !== projectId ||
			(member.componentId !== undefined && !validId(member.componentId)) ||
			(member.hash !== undefined && !isPublicationDigest(member.hash))
		)
			throw new Error('Invalid project member or namespace.');
		return {
			id,
			kind: member.kind,
			path: member.path,
			componentId: member.componentId,
			url: member.url,
			heads: heads(member.heads),
			hash: member.hash
		};
	});
	return {
		version: 1 as const,
		projectId,
		historyUrl,
		checkpointId: checkpoint.id,
		branchId: checkpoint.branchId,
		rootUrl: checkpoint.rootUrl,
		rootHeads: heads(checkpoint.rootHeads),
		members
	};
}

export type PublicationPin = ReturnType<typeof publicationPin>;

export function publicationDigest(pin: PublicationPin) {
	return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(pin))));
}

export function selectPin(
	projectId: string,
	historyUrl: AutomergeUrl,
	history: ProjectHistoryDocument,
	checkpointId: string
) {
	if (
		history.type !== 'digitable-project-history' ||
		history.schemaVersion !== 2 ||
		typeof history.checkedOutBranchId !== 'string' ||
		[history.checkpoints, history.branches, history.merges].some(
			(map) => !map || typeof map !== 'object' || Array.isArray(map)
		) ||
		!isCheckpointId(checkpointId)
	)
		throw new Error('Unsupported project history.');
	for (const key of ['type', 'schemaVersion', 'checkpoints', 'branches']) checkKey(history, key);
	if (!Object.hasOwn(history.checkpoints, checkpointId)) throw new SyncPending('checkpoint');
	checkKey(history.checkpoints, checkpointId);
	const checkpoint = history.checkpoints[checkpointId];
	checkConflicts(checkpoint);
	if (
		checkpoint.rootUrl?.length > 64 ||
		!isProjectCheckpoint(checkpoint) ||
		checkpoint.id !== checkpointId
	)
		throw new Error('Invalid project checkpoint.');
	const branch = history.branches[checkpoint.branchId];
	checkKey(history.branches, checkpoint.branchId);
	if (
		branch?.rootUrl?.length > 64 ||
		!isProjectBranch(branch) ||
		branch.deletedAt !== undefined ||
		branch.mergedAt !== undefined ||
		branch.rootUrl !== checkpoint.rootUrl
	)
		throw new Error('Invalid checkpoint branch.');
	checkConflicts(branch);
	return publicationPin(projectId, historyUrl, checkpoint);
}

export function verifyInventory(pin: PublicationPin, root: ProjectDocument) {
	if (
		!isProjectDocument(root) ||
		Object.keys(root.members).length !== pin.members.length ||
		Object.keys(root.components).length > 512
	)
		throw new Error('Invalid checkpoint root.');
	for (const member of pin.members) {
		const entry = root.members[member.id];
		if (
			!Object.hasOwn(root.members, member.id) ||
			entry.url !== member.url ||
			entry.path !== member.path ||
			entry.kind !== member.kind ||
			entry.componentId !== member.componentId ||
			entry.hash !== member.hash
		)
			throw new Error('Checkpoint does not match the project inventory.');
	}
	const errors = validateProjectStructure(root);
	if (errors.length) throw new Error(errors[0]);
	for (const path of ['game.ts', 'setup/table.svg']) {
		if (!pin.members.some((member) => member.path === path)) throw new Error(`Missing ${path}.`);
	}
}
