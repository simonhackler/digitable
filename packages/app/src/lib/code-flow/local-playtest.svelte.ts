import type { ProjectSnapshot } from '$lib/collaboration';
import type { TablePlayback } from '$lib/play/playback';
import type { RulesLayout } from '@svg-table/table/rules';
import type { worker } from './sandbox';
import { tryAsync } from 'wellcrafted/result';
import { extractErrorMessage } from 'wellcrafted/error';

function version(snapshot: ProjectSnapshot) {
	const members = (
		['code-flow', 'table-setup', 'component-data', 'component-svg', 'asset'] as const
	).flatMap((kind) => snapshot.members(kind).map((member) => [member.path, member.heads]));
	return JSON.stringify(members.sort(([a], [b]) => String(a).localeCompare(String(b))));
}

// The open project owns the worker and playback cursors. The play route
// attaches a renderer only while the table is on screen.
export class LocalPlaytestSession {
	connection = $state.raw<TablePlayback>();
	layout = $state.raw<RulesLayout>();
	mode = $state<'auto' | 'manual' | 'private'>('auto');
	handoff = $state('');
	seat = $state('');
	revision = $state(-1);
	error = $state('');
	busy = $state(false);
	running = $state(false);
	private implementation = '';
	private active: string[] = [];
	private generation = 0;
	private runtime?: ReturnType<typeof worker>;

	changed(snapshot: ProjectSnapshot) {
		return this.running && this.implementation !== version(snapshot);
	}

	end() {
		this.generation++;
		this.runtime?.stop();
		this.runtime = undefined;
		this.running = false;
		this.busy = false;
		this.connection?.close();
		this.connection = undefined;
		this.layout = undefined;
		this.active = [];
		this.handoff = '';
		this.seat = '';
		this.error = '';
		this.revision = -1;
	}

	async switchTo(seat: string) {
		const connection = this.connection;
		if (!connection || this.busy || this.handoff) return;
		this.busy = true;
		await connection.leave();
		if (this.connection !== connection || !this.runtime) return;
		if (this.mode === 'private') {
			this.handoff = seat;
			this.busy = false;
			return;
		}
		this.runtime.send({ seat });
	}

	confirm() {
		const seat = this.handoff;
		if (!seat || this.busy || !this.runtime || !this.connection) return;
		this.busy = true;
		this.runtime.send({ seat, cursor: this.connection.cursor(seat) });
	}

	followTurn() {
		const next = this.active[0];
		if (!next || this.active.includes(this.seat) || this.mode === 'manual') return;
		void this.switchTo(next);
	}

	async start(snapshot: ProjectSnapshot, project: string, playerCount?: number) {
		this.end();
		const generation = this.generation;
		this.busy = true;
		const fail = (message: string) => {
			if (generation !== this.generation) return;
			this.end();
			this.error = message;
		};
		const result = await tryAsync({
			try: async () => {
				const source = snapshot.member('code-flow', 'game.ts')?.document.content;
				if (!source) throw new Error('Add game rules in Code Flow before starting a game.');
				const [
					{ compile, worker },
					{ renderRules },
					{ compileTable, setupReferences },
					{ tableLayout, cardArtwork },
					{ TablePlayback, batch, rejection }
				] = await Promise.all([
					import('./sandbox'),
					import('$lib/playtests/render-rules'),
					import('@svg-table/table/setup'),
					import('@svg-table/table/rules'),
					import('$lib/play/playback')
				]);
				const code = compile(source);
				const { rules } = await renderRules(project, snapshot, project);
				if (generation !== this.generation) return;
				const { table, decks, background } = rules;
				const art = cardArtwork(decks);
				const setupData = compileTable(table, decks);
				this.layout = tableLayout(table, background);
				this.implementation = version(snapshot);
				const connection = new TablePlayback((type, payload) => {
					if (type !== 'rules:move' || this.connection !== connection || this.busy || this.handoff)
						return;
					this.busy = true;
					this.runtime?.send(payload);
				});
				const present = async (data: ReturnType<typeof batch.parse>) => {
					const { seat, active } = data;
					const completed = await connection.present(
						data,
						(revision) => {
							this.revision = revision;
							this.seat = seat;
						},
						() => {
							this.handoff = '';
						}
					);
					if (generation !== this.generation) return;
					this.connection = connection;
					this.running = true;
					this.busy = false;
					if (!completed) {
						this.handoff = seat;
						return;
					}
					this.active = connection.state.seats.get(seat)!.finished ? [] : active;
					this.followTurn();
				};
				this.runtime = worker(
					{
						code,
						playerCount,
						physical: { gameId: project, table: setupData, art },
						preview: {
							generated: { table, setup: setupReferences(table) },
							setupData,
							labels: new Map()
						}
					},
					(data) => {
						if (generation !== this.generation) return true;
						const failure = rejection.safeParse(data);
						if (failure.success) {
							if (!connection.reject(failure.data.rejected)) return 'ignore';
							this.busy = false;
							return true;
						}
						const parsed = batch.safeParse(data);
						if (!parsed.success) return false;
						const { accepted, frames, restore } = parsed.data;
						// Only a requested handoff or initial load can replace the decoder.
						// A move always carries its receipt and one committed frame together.
						if (accepted) {
							if (
								restore.length ||
								frames.length !== 1 ||
								frames[0].revision !== accepted.committedRevision
							)
								return false;
							if (!connection.submissions.accept(accepted)) return 'ignore';
						} else if (!restore.length || connection.submissions.status === 'pending')
							return 'ignore';
						void present(parsed.data).catch((cause) => fail(extractErrorMessage(cause)));
						return true;
					},
					fail
				);
			},
			catch: (cause) => ({ error: extractErrorMessage(cause), data: null })
		});
		if (result.error) fail(result.error);
	}
}
