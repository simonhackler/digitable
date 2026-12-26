import type { ProjectSnapshot } from '$lib/collaboration';
import type { TableConnection } from '$lib/play/room-types';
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

// Owned by the open project. A renderer leases a single decoder; returning
// to play gets a fresh snapshot from the same authoritative worker.
export class LocalPlaytestSession {
	connection = $state.raw<TableConnection>();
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
		this.connection = undefined;
		this.layout = undefined;
		this.active = [];
		this.handoff = '';
		this.seat = '';
		this.error = '';
		this.revision = -1;
	}

	switchTo(seat: string) {
		if (!this.runtime || this.busy) return;
		this.busy = true;
		this.handoff = '';
		this.connection = undefined;
		this.runtime.send({ seat });
	}

	followTurn() {
		const next = this.active[0];
		if (!next || this.active.includes(this.seat) || this.mode === 'manual') return;
		if (this.mode === 'private') {
			this.connection = undefined;
			this.handoff = next;
			return;
		}
		this.switchTo(next);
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
					{ Decoder, getDecoderStateCallbacks },
					{ BoardGameRoomState },
					{ z }
				] = await Promise.all([
					import('./sandbox'),
					import('$lib/playtests/render-rules'),
					import('@svg-table/table/setup'),
					import('@svg-table/table/rules'),
					import('@colyseus/schema'),
					import('boardgame-server/src/sync/schema/MyRoomState'),
					import('zod')
				]);
				const code = compile(source);
				const { rules } = await renderRules(project, snapshot, project);
				if (generation !== this.generation) return;
				const { table, decks, background } = rules;
				const art = cardArtwork(decks);
				const setupData = compileTable(table, decks);
				this.layout = tableLayout(table, background);
				this.implementation = version(snapshot);
				const frame = z.object({
					full: z.boolean(),
					bytes: z.instanceof(Uint8Array),
					seat: z.string(),
					active: z.array(z.string())
				});
				let decoder: InstanceType<typeof Decoder<InstanceType<typeof BoardGameRoomState>>>;
				let update: (() => void) | undefined;
				let reject: (() => void) | undefined;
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
						this.busy = false;
						if (data && typeof data === 'object' && 'rejected' in data) {
							reject?.();
							return true;
						}
						const parsed = frame.safeParse(data);
						if (!parsed.success) return false;
						const { full, bytes, seat, active } = parsed.data;
						if (full) decoder = new Decoder(new BoardGameRoomState());
						decoder.decode(bytes);
						const state = decoder.state;
						const record = state.seats.get(seat);
						if (!record || state.seats.size !== 1) return false;
						this.running = true;
						this.revision = record.revision;
						this.seat = seat;
						this.active = record.finished ? [] : active;
						this.followTurn();
						if (this.handoff || this.busy) return true;
						if (!full) {
							update?.();
							return true;
						}
						const connection: TableConnection = {
							state,
							sessionId: seat,
							callbacks: getDecoderStateCallbacks(decoder),
							send: (type, payload) => {
								if (type !== 'rules:move' || this.connection !== connection || this.busy) return;
								this.busy = true;
								this.runtime?.send(payload);
							},
							subscribe(change) {
								update = change;
								return () => {
									if (update === change) update = undefined;
								};
							},
							onRejected(handler) {
								reject = handler;
								return () => {
									if (reject === handler) reject = undefined;
								};
							},
							destroy: () => {
								if (this.connection === connection) this.connection = undefined;
							}
						};
						this.connection = connection;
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
