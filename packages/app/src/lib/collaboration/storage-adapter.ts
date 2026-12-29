import type { StorageAdapter } from '@automerge/automerge-repo-subduction';
import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import { readFile, readText, removeFile, writeFile } from './filesystem';
import { withProjectLock } from './project-lock';

type Index = Map<string, string>;
const indexFile = 'index.json';

// Immutable values let one writable-stream close publish a whole batch. A crash
// before publication can leave unused blobs, never a partially applied batch.
export class FsDirStorageAdapter implements StorageAdapter {
	constructor(
		private readonly root: FsDir,
		private readonly project: string
	) {}

	private transaction<T>(operation: (index: Index) => Promise<T>) {
		return withProjectLock(`storage:${this.project}`, async () => {
			const source = await readText(this.root, indexFile);
			const index: Index = new Map(source === undefined ? [] : JSON.parse(source));
			return operation(index);
		});
	}

	private async load(index: Index, key: string) {
		const name = index.get(key);
		if (name === undefined) return undefined;
		if (!/^[0-9a-f-]{36}$/.test(name)) throw new Error('Invalid Automerge storage entry.');
		const file = await readFile(this.root, name);
		if (!file) throw new Error(`Missing Automerge data for ${key}.`);
		return new Uint8Array(await file.arrayBuffer());
	}

	loadMany(keys: readonly string[]) {
		return this.transaction((index) => Promise.all(keys.map((key) => this.load(index, key))));
	}

	loadPrefix(prefix: string) {
		return this.transaction((index) =>
			Promise.all(
				matching(index, prefix).map(async (key): Promise<[string, Uint8Array]> => [
					key,
					(await this.load(index, key))!
				])
			)
		);
	}

	list(prefix: string) {
		return this.transaction(async (index) => matching(index, prefix));
	}

	private async commit(index: Index, entries: Map<string, Uint8Array<ArrayBuffer> | null>) {
		if (!entries.size) return;
		const retired: string[] = [];
		await Promise.all(
			Array.from(entries, async ([key, value]) => {
				const old = index.get(key);
				if (old && /^[0-9a-f-]{36}$/.test(old)) retired.push(old);
				if (value === null) {
					index.delete(key);
					return;
				}
				const name = crypto.randomUUID();
				await writeFile(this.root, name, value);
				index.set(key, name);
			})
		);
		await writeFile(this.root, indexFile, JSON.stringify([...index]));
		await Promise.allSettled(retired.map((name) => removeFile(this.root, name)));
	}

	saveBatch(entries: readonly [string, Uint8Array][]) {
		const copies = new Map(entries.map(([key, data]) => [key, Uint8Array.from(data)]));
		return this.transaction((index) => this.commit(index, copies));
	}

	removeBatch(keys: readonly string[]) {
		return this.transaction((index) => this.commit(index, new Map(keys.map((key) => [key, null]))));
	}

	removeRange(prefix: string) {
		return this.transaction((index) =>
			this.commit(index, new Map(matching(index, prefix).map((key) => [key, null])))
		);
	}

	compareAndSwap(key: string, expected: Uint8Array | null, replacement: Uint8Array | null) {
		const before = expected && Uint8Array.from(expected);
		const after = replacement && Uint8Array.from(replacement);
		return this.transaction(async (index) => {
			const current = await this.load(index, key);
			if (
				before === null
					? current !== undefined
					: !current ||
						current.length !== before.length ||
						before.some((byte, i) => byte !== current[i])
			)
				return false;
			await this.commit(index, new Map([[key, after]]));
			return true;
		});
	}
}

function matching(index: Index, prefix: string) {
	return [...index.keys()].filter((key) => key.startsWith(prefix)).sort();
}
