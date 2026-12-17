// Collect requests made in one turn. A foreground batch can bypass background
// discovery waiting on a missing remote document. Only the commit takes a lock.
export function createProjectLoader(
	load: (paths: string[]) => Promise<void>,
	pathOf = (path: string) => path
) {
	type Task = PromiseWithResolvers<void> & { priority: boolean };
	const queued = new Map<string, Task>();
	const active = new Map<string, Task>();
	let stopped = false;
	let running = 0;

	async function run(batch: [string, Task][]): Promise<void> {
		const paths = batch.map(([path]) => path);
		try {
			await load(paths);
			for (const [path, task] of batch) {
				active.delete(path);
				task.resolve();
			}
		} catch (error) {
			// Isolate a malformed file without rejecting unrelated dependencies.
			if (batch.length === 1) {
				active.delete(batch[0][0]);
				batch[0][1].reject(error);
				return;
			}
			const mid = Math.floor(batch.length / 2);
			await run(batch.slice(0, mid));
			await run(batch.slice(mid));
		}
	}

	function pump() {
		if (stopped || running >= 2 || !queued.size) return;
		const priority = Array.from(queued.values()).some((task) => task.priority);
		if (!priority && running) return;
		const batch: [string, Task][] = [];
		// Background discovery must not tie rules or one deck to a remote
		// document needed by another page. Commit local edits before assets.
		const candidates = Array.from(queued).filter(
			([path, task]) => !active.has(path) && task.priority === priority
		);
		const first = candidates.find(([key]) => !pathOf(key).startsWith('assets/')) ?? candidates[0];
		if (!first) return;
		const file = pathOf(first[0]);
		const assets = file.startsWith('assets/');
		const folder = file.slice(0, file.lastIndexOf('/') + 1);
		for (const [path, task] of candidates) {
			const next = pathOf(path);
			if (next.startsWith('assets/') !== assets) continue;
			if (!priority && !assets && !(folder ? next.startsWith(folder) : next === file)) continue;
			queued.delete(path);
			active.set(path, task);
			batch.push([path, task]);
			if (batch.length === (priority ? 16 : 8)) break;
		}
		running++;
		void run(batch).finally(() => {
			running--;
			pump();
		});
	}

	return {
		promote() {
			for (const task of queued.values()) task.priority = true;
			pump();
		},
		demote() {
			for (const task of queued.values()) task.priority = false;
		},
		request(path: string, priority = false, changed = false): Promise<void> {
			if (stopped) return Promise.reject(new Error('The project session is closing.'));
			// A new change during I/O needs a subsequent pass; ordinary readers share the work.
			const existing = queued.get(path) ?? (!changed && active.get(path));
			if (existing) {
				if (priority && !existing.priority) {
					existing.priority = true;
					queueMicrotask(pump);
				}
				return existing.promise;
			}
			const task = { ...Promise.withResolvers<void>(), priority };
			queued.set(path, task);
			if (queued.size === 1 || priority) queueMicrotask(pump);
			return task.promise;
		},
		async drain() {
			while (queued.size || active.size) {
				await Promise.allSettled(
					[...active.values(), ...queued.values()].map((task) => task.promise)
				);
			}
		},
		async close() {
			stopped = true;
			for (const task of queued.values()) task.reject(new Error('The project session is closing.'));
			queued.clear();
			await Promise.allSettled(Array.from(active.values(), (task) => task.promise));
		}
	};
}
