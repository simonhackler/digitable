import { joinFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import type { Chunk, Repo, StorageAdapterInterface, StorageKey } from '@automerge/automerge-repo';
import { readFile, removeFile, writeFile } from './filesystem';
import { withProjectLock } from './project-lock';

/** Repo's autosave and explicit flush share this subsystem. Join saves before
 * compression, not at the adapter (where both snapshots already exist).
 * Automerge supplies the same immutable document until its heads change. */
export function coalesceProjectSaves(repo: Repo) {
	const storage = repo.storageSubsystem;
	if (!storage) return;
	const save = storage.saveDoc.bind(storage);
	const pending = new Map<string, { document: unknown; promise: Promise<void> }>();
	storage.saveDoc = (id, document) => {
		const active = pending.get(id);
		if (active && active.document === document) return active.promise;
		const promise = save(id, document).finally(() => {
			if (pending.get(id)?.promise === promise) pending.delete(id);
		});
		pending.set(id, { document, promise });
		return promise;
	};
}

export class FsDirStorageAdapter implements StorageAdapterInterface {
	private readonly documents = storageLanes('storage', 6);
	private readonly sync = storageLanes('sync', 2);
	private readonly directories = new Map<string, FsDir>();

	constructor(
		private readonly root: FsDir,
		private readonly lockId = root.name
	) {}

	async load(key: StorageKey): Promise<Uint8Array | undefined> {
		return this.enqueue(key, async () => {
			const file = await readFile(this.root, joinFsPath(...valuePath(key)));
			return file ? new Uint8Array(await file.arrayBuffer()) : undefined;
		});
	}

	save(key: StorageKey, data: Uint8Array): Promise<void> {
		const copy = data.slice();
		return this.enqueue(key, () => writeFile(this.root, joinFsPath(...valuePath(key)), copy));
	}

	remove(key: StorageKey): Promise<void> {
		return this.enqueue(key, () => removeFile(this.root, joinFsPath(...valuePath(key))));
	}

	async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
		return this.enqueue(keyPrefix, async () => {
			const [id, kind] = keyPrefix;
			// Repo reads snapshot then incremental. Pass the common parent between
			// those reads, never a listing or bytes that another tab could change.
			const cached = kind === 'incremental' && this.directories.get(id);
			if (cached) this.directories.delete(id);
			const parent = cached || (await openDirectory(this.root, physicalPrefix([id])));
			if (!parent) return [];
			if (kind === 'snapshot') this.directories.set(id, parent);
			const directory = kind
				? await openDirectory(parent, keyPrefix.slice(1).map(encodeKeyPart))
				: parent;
			if (!directory) return [];
			const files = await walkFiles(directory, keyPrefix);
			return Promise.all(
				files.map(async ({ file, key }) => ({
					key,
					data: new Uint8Array(await file.arrayBuffer())
				}))
			);
		});
	}

	removeRange(keyPrefix: StorageKey): Promise<void> {
		return this.enqueue(keyPrefix, () => {
			this.directories.delete(keyPrefix[0]);
			return removeFile(this.root, joinFsPath(...physicalPrefix(keyPrefix)), { recursive: true });
		});
	}

	async close(): Promise<void> {
		await Promise.all([...this.documents, ...this.sync].map((lane) => lane.ready));
		this.directories.clear();
	}

	private enqueue<T>(key: StorageKey, operation: () => Promise<T>): Promise<T> {
		validateKey(key);
		const [id, kind] = key;
		// Snapshots and increments stay ordered together. Only a bare document
		// prefix spans both queues and needs both cross-tab locks.
		const hash = id.charCodeAt(id.length - 1);
		const document = this.documents[hash % this.documents.length];
		const sync = this.sync[hash % this.sync.length];
		const lanes = kind ? [kind === 'sync-state' ? sync : document] : [document, sync];
		const run = lanes.reduceRight(
			(next, lane) => () => withProjectLock(`${lane.name}:${this.lockId}:${id}`, next),
			operation
		);
		const current = Promise.all(lanes.map((lane) => lane.ready)).then(run);
		const done = current.then(
			() => undefined,
			() => undefined
		);
		for (const lane of lanes) lane.ready = done;
		return current;
	}
}

function storageLanes(name: string, count: number) {
	return Array.from({ length: count }, () => ({ name, ready: Promise.resolve() }));
}

const VALUE_FILE = 'value';

function physicalPrefix(key: StorageKey): string[] {
	const encoded = key.map(encodeKeyPart);
	return [encoded[0].slice(0, 2), ...encoded];
}

function valuePath(key: StorageKey): string[] {
	return [...physicalPrefix(key), VALUE_FILE];
}

// Repo writes its adapter ID before the first project scan finishes. After an
// interrupted scan, only this path (or an empty prefix of it) is safe to ignore.
export async function hasStoredProjectData(root: FsDir): Promise<boolean> {
	const path: string[] = [];
	for (const part of valuePath(['storage-adapter-id'])) {
		const entries = await root.list(path.length ? joinFsPath(...path) : undefined);
		if (entries.error) throw new Error(entries.error.message, { cause: entries.error });
		if (!entries.data.length) return false;
		const kind = part === VALUE_FILE ? 'file' : 'directory';
		if (entries.data.some((entry) => entry.name !== part || entry.kind !== kind)) return true;
		path.push(part);
	}
	return false;
}

async function openDirectory(root: FsDir, path: string[]) {
	const directory = await root.openDir(joinFsPath(...path));
	if (directory.error?.name === 'NotFoundError') return undefined;
	if (directory.error) throw new Error(directory.error.message, { cause: directory.error });
	return directory.data;
}

function validateKey(key: StorageKey): void {
	if (!key.length) throw new Error('Automerge storage keys cannot be empty.');
	for (const part of key) {
		if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) {
			throw new Error(`Invalid Automerge storage key component: ${part}`);
		}
	}
}

async function walkFiles(
	directory: FsDir,
	key: StorageKey
): Promise<Array<{ file: File; key: StorageKey }>> {
	const listed = await directory.list();
	if (listed.error) throw new Error(listed.error.message, { cause: listed.error });

	const files: Array<{ file: File; key: StorageKey }> = [];
	for (const entry of listed.data) {
		if (entry.kind === 'directory') {
			const child = await directory.openDir(entry.name);
			if (child.error) throw new Error(child.error.message, { cause: child.error });
			files.push(...(await walkFiles(child.data, [...key, decodeKeyPart(entry.name)])));
			continue;
		}

		if (entry.name !== VALUE_FILE) continue;
		const file = await directory.read(entry.name);
		if (file.error) throw new Error(file.error.message, { cause: file.error });
		files.push({ file: file.data, key });
	}
	return files;
}

function encodeKeyPart(value: string): string {
	return Array.from(new TextEncoder().encode(value), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
}

function decodeKeyPart(value: string): string {
	if (!value || value.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value)) {
		throw new Error('Invalid encoded Automerge storage key.');
	}
	const bytes = Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
	return new TextDecoder().decode(bytes);
}
