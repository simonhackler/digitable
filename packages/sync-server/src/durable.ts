import { DatabaseSync } from 'node:sqlite';
import type { StorageAdapter } from '@automerge/automerge-repo-subduction';
import { PublicationTooLarge, SyncPending } from '@digitable/project';

// Same BLOB-key format and prefix ordering as SQLiteStorageAdapter v3. A
// single read transaction sees only committed rows, even during compaction.
// Check lengths before bringing any blob into JS. The adapter's ordinary
// loadPrefix() eagerly allocates every matching blob.
export function durableStorage(filename: string) {
	const db = new DatabaseSync(filename, { readOnly: true });
	db.exec('BEGIN');
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='entries'").get() ||
		!db.prepare('SELECT 1 FROM entries WHERE key = ?').get(Buffer.from('subduction/version'))
	) {
		db.close();
		throw new SyncPending('history');
	}
	const length = db.prepare('SELECT length(data) AS size FROM entries WHERE key = ?');
	const get = db.prepare('SELECT data FROM entries WHERE key = ?');
	const range = db.prepare('SELECT key FROM entries WHERE key >= ? AND key < ? ORDER BY key');
	let bytes = 48 * 1024 * 1024;
	let rows = 100_000;
	function charge(cost: number) {
		bytes -= cost;
		if (--rows < 0 || bytes < 0) throw new PublicationTooLarge('Repository read limit exceeded.');
	}
	function read(key: string) {
		const encoded = Buffer.from(key);
		const row = length.get(encoded);
		charge(Number(row?.size ?? 0));
		return row ? (get.get(encoded)!.data as Uint8Array) : undefined;
	}
	function list(prefix: string) {
		const lower = Buffer.from(prefix);
		const keys: string[] = [];
		for (const row of range.iterate(lower, Buffer.concat([lower, Buffer.from([255])]))) {
			const key = Buffer.from(row.key as Uint8Array);
			charge(key.length);
			keys.push(key.toString());
		}
		return keys;
	}
	async function readonly(): Promise<never> {
		throw new Error('Publication storage is read-only.');
	}
	const storage: StorageAdapter = {
		async list(prefix) {
			return list(prefix);
		},
		async loadMany(keys) {
			return keys.map(read);
		},
		async loadPrefix(prefix) {
			return list(prefix).map((key) => [key, read(key)!]);
		},
		compareAndSwap: readonly,
		saveBatch: readonly,
		removeBatch: readonly,
		removeRange: readonly,
		async close() {
			db.close();
		}
	};
	return { storage, exceeded: () => bytes < 0 || rows < 0 };
}
