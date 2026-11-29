import { Ok, tryAsync, trySync } from 'wellcrafted/result';
import {
	fsFailed,
	type FsChanges,
	type FsDir
} from '$lib/components/file-browser/adapters/adapter';
import { pollDirectory } from '$lib/components/file-browser/adapters/watch';
import { gameMetadataMaterializer } from '$lib/collaboration/game-metadata';
import { isPlaytestImportFolderName } from '$lib/playtests/project-transfer';

export type DiscoveredProject = { name: string; description: string; tags: string[] };

/** Observe directory membership and game.json only. Project sessions own document inventories. */
export async function observeProjects(
	fs: FsDir,
	options: {
		onChange: (projects: DiscoveredProject[]) => void;
		onRemove: (name: string) => void;
		onError: (message: string) => void;
	}
): Promise<() => void> {
	const projects = new Map<string, DiscoveredProject>();
	const pending = new Set<string>();
	let directories = new Set<string>();
	let all = true;
	let running: Promise<void> | undefined;
	let stopped = false;
	const publish = () => {
		if (!stopped)
			options.onChange([...projects.values()].sort((a, b) => a.name.localeCompare(b.name)));
	};

	function refresh(): Promise<void> {
		if (running) return running;
		running = (async () => {
			do {
				const full = all;
				all = false;
				const changed = new Set(pending);
				pending.clear();
				const entries = await fs.list();
				if (stopped) return;
				if (entries.error) {
					options.onError(entries.error.message);
					return;
				}
				const names = new Set(
					entries.data
						.filter(
							(entry) =>
								entry.kind === 'directory' &&
								!entry.name.startsWith('.') &&
								!isPlaytestImportFolderName(entry.name)
						)
						.map((entry) => entry.name)
				);
				const previous = directories;
				directories = names;
				for (const name of previous) {
					if (names.has(name)) continue;
					projects.delete(name);
					options.onRemove(name);
				}
				publish();
				for (const name of names) {
					if (!full && !changed.has(name) && previous.has(name)) continue;
					const source = await fs.readText(`${name}/game.json`);
					if (stopped) return;
					// A later filesystem event will re-read this entry, rather than publishing a stale read.
					if (all || pending.has(name)) continue;
					if (source.error) {
						if (source.error.name !== 'NotFoundError') options.onError(source.error.message);
						if (source.error.name === 'NotFoundError') projects.delete(name);
						publish();
						continue;
					}
					const metadata = trySync({
						try: () => gameMetadataMaterializer.parse(source.data, { hash: '' }),
						catch: () => Ok(null)
					}).data;
					projects.set(name, {
						name,
						description: metadata?.description ?? '',
						tags: metadata?.tags ?? []
					});
					publish();
				}
			} while (!stopped && (all || pending.size));
		})().finally(() => {
			running = undefined;
		});
		return running;
	}

	function changed(paths: FsChanges): void {
		if (stopped) return;
		if (paths === null) all = true;
		for (const path of paths ?? []) {
			const parts = path.split('/');
			if (parts[0].startsWith('.')) continue;
			if (parts.length === 1 || (parts.length === 2 && parts[1] === 'game.json'))
				pending.add(parts[0]);
		}
		if (all || pending.size) void refresh();
	}
	const observation = { depth: 2 };
	const watched = fs.watch
		? await fs.watch(changed, observation)
		: await tryAsync({
				try: () => pollDirectory(fs, changed, observation),
				catch: (cause) => fsFailed('watch', cause)
			});
	if (watched.error) options.onError(watched.error.message);
	changed(null);
	return () => {
		stopped = true;
		watched.data?.();
	};
}
