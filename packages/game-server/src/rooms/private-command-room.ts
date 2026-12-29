import { type AuthContext, type Client, ServerError } from 'colyseus';
import { verifyAndConsumeGameTicket } from '@svg-table/db/tickets';
import { getPlaytestSetup, hashPassword, verifyPassword } from '@svg-table/db/private-rooms';

import { StateView } from '@colyseus/schema';
import { claimMatch, endMatch, saveMatch, type Publication } from '@svg-table/db/rules';
import { artifacts, executor } from '../rules/host';
import { submissions } from '../rules/queue';
import { projection } from '../sync/runtime';
import { opaqueId } from '../sync/presentation';
import { CommandRoom } from './command-room';
import { isFiniteCoordinate } from './layout-state';
import {
	BoardGameRoomState,
	Player,
	type CursorMessage,
	type RoomPhase
} from '../sync/schema/MyRoomState';

const PRIVATE_ROOM_RECONNECTION_SECONDS = 60;
const MAX_PLAYERS = 20;

type JoinOptions = {
	privateRoomId?: string;
	playtestId?: string;
	roomName?: string;
	password?: string;
	minPlayers?: number;
	maxPlayers?: number;
};

type PrivateRoomAuth = {
	userId: string;
	privateRoomId: string;
	role: string;
	name: string;
};

type PrivateRoomMetadata = {
	privateRoomId: string;
	playtestId: string;
	roomName: string;
	phase: RoomPhase;
	playerCount: number;
	minPlayers: number;
	maxPlayers: number;
	isFull: boolean;
	hasPassword: boolean;
};

type PrivateCommandRoomClient = Client<{ auth: PrivateRoomAuth }>;

function requirePlayerLimit(value: number | undefined, label: string) {
	if (!Number.isInteger(value) || value < 1 || value > MAX_PLAYERS) {
		throw new ServerError(400, `${label} must be an integer from 1 to ${MAX_PLAYERS}`);
	}
	return value;
}

function normalizeRoomName(value: string | undefined) {
	const roomName = value?.trim().replace(/\s+/g, ' ').slice(0, 80) ?? '';
	if (!roomName) {
		throw new ServerError(400, 'Missing roomName');
	}
	return roomName;
}

function normalizePassword(value: string | undefined) {
	return value?.trim() ?? '';
}

export class PrivateCommandRoom extends CommandRoom<PrivateRoomMetadata, PrivateRoomAuth> {
	private privateRoomId = '';
	private playtestId = '';
	private passwordHash: string | null = null;
	private publication?: Publication;
	private fence?: string;
	private rules?: ReturnType<typeof projection>;
	private queue?: ReturnType<typeof submissions>;
	private startup?: AbortController;
	private savingStart = false;
	private disposed = false;
	private durable = false;
	private seats = new Map<string, string>();

	static async onAuth(
		token: string,
		options: JoinOptions,
		_context: AuthContext
	): Promise<PrivateRoomAuth> {
		if (!options.privateRoomId) {
			throw new ServerError(400, 'Missing privateRoomId');
		}

		if (!token) {
			throw new ServerError(401, 'Missing game ticket');
		}

		const ticket = await verifyAndConsumeGameTicket({
			token,
			expectedPrivateRoomId: options.privateRoomId
		});

		if (!ticket) {
			throw new ServerError(401, 'Invalid game ticket');
		}

		return ticket;
	}

	async onCreate(options: JoinOptions = {}) {
		if (!options.privateRoomId) {
			throw new ServerError(400, 'Missing privateRoomId');
		}
		if (!options.playtestId) {
			throw new ServerError(400, 'Missing playtestId');
		}

		this.privateRoomId = options.privateRoomId;
		this.playtestId = options.playtestId;
		// Colyseus starts its patch timer before awaiting onCreate.
		super.onCreate();
		this.state.phase = 'lobby';
		const setup = await getPlaytestSetup(this.playtestId, this.privateRoomId);
		if (!setup) throw new ServerError(403, 'Invalid playtest room');
		if (setup.legacy) throw new ServerError(503, 'Rules migration required');
		// Loading verified art and restoring a checkpoint may outlast the
		// initial seat reservation timer. Arm it only for a ready lobby.
		if (setup.publicationId) this.autoDispose = false;
		const game =
			setup.publicationId &&
			(await artifacts(setup.publicationId).catch(() => {
				throw new ServerError(503, 'Rules unavailable');
			}));
		const minPlayers = game?.minPlayers ?? requirePlayerLimit(options.minPlayers, 'minPlayers');
		const maxPlayers = game?.maxPlayers ?? requirePlayerLimit(options.maxPlayers, 'maxPlayers');
		if (maxPlayers < minPlayers) {
			throw new ServerError(400, 'maxPlayers must be greater than or equal to minPlayers');
		}
		const roomName = normalizeRoomName(options.roomName);
		const password = normalizePassword(options.password);
		this.passwordHash = password ? hashPassword(password) : null;
		this.maxClients = maxPlayers;

		this.state.roomName = roomName;
		this.state.minPlayers = minPlayers;
		this.state.maxPlayers = maxPlayers;
		if (game) {
			this.publication = game;
			// Only the lobby command is shared. In particular, never accept client init.
			for (const key of this.roomCommands.keys()) {
				if (key !== 'ready') this.roomCommands.delete(key);
			}
			this.onMessage('rules:move', (client, request: unknown) => {
				const seat = this.seatFor(client);
				if (!seat) return;
				this.queue?.submit(
					seat,
					{
						session: client.sessionId,
						ownsSeat: () => this.clients.includes(client) && this.seatFor(client) === seat,
						reply: (pair, result) =>
							client.send('code' in result ? 'rules:rejected' : 'rules:accepted', {
								...pair,
								...result
							})
					},
					request
				);
			});
			try {
				const { fence, match, passwordHash } = await claimMatch(
					this.privateRoomId,
					game.id,
					this.roomId,
					roomName,
					this.passwordHash
				);
				this.fence = fence;
				this.passwordHash = passwordHash;
				if (!match) this.autoDispose = true;
				if (match) {
					this.durable = true;
					await executor(game, match.roster.length, match.seed).restore(
						match.execution,
						AbortSignal.timeout(10000)
					);
					this.rebuild(match);
				}
			} catch {
				throw new ServerError(503, 'Rules unavailable');
			}
			return this.onLobbyChanged();
		}
		this.onMessage('selection', (client, ids: unknown) => {
			const player = this.state.players.get(client.sessionId);
			if (!player || this.state.phase !== 'playing' || !Array.isArray(ids)) return;
			if (ids.length > this.state.components.size) return;

			const next = new Set<string>();
			for (const id of ids) {
				if (typeof id !== 'string' || !this.state.components.has(id)) continue;
				if (this.state.positions.get(id)?.visible) next.add(id);
			}
			for (const id of player.selection.keys()) {
				if (!next.has(id)) player.selection.delete(id);
			}
			for (const id of next) {
				if (!player.selection.has(id)) player.selection.set(id, true);
			}
		});
		this.onMessage('cursor', (client, point: unknown) => {
			if (this.state.phase !== 'playing' || !this.state.players.has(client.sessionId)) return;
			if (point === null) {
				this.broadcastCursor(client, null);
				return;
			}
			if (
				typeof point !== 'object' ||
				!('x' in point) ||
				!('y' in point) ||
				!isFiniteCoordinate(point.x) ||
				!isFiniteCoordinate(point.y)
			)
				return;
			this.broadcastCursor(client, { x: point.x, y: point.y });
		});

		await this.updateListingMetadata();
	}

	private seatFor(client: PrivateCommandRoomClient) {
		// A replaced connection may still be open but no longer owns a player.
		const player = this.state.players.get(client.sessionId);
		if (player && player.userId === client.auth.userId) return this.seats.get(player.userId);
	}

	private assignView(client: PrivateCommandRoomClient) {
		const seat = this.seatFor(client);
		client.view = (seat && this.rules?.views.get(seat)) || new StateView();
	}

	onReconnect(client: PrivateCommandRoomClient) {
		if (!this.rules) return;
		if (!this.seatFor(client)) throw new ServerError(403, 'Seat has been replaced');
		this.assignView(client);
	}

	// Draws, stacks and removals must clear everyone's selection in the same patch.
	onBeforePatch() {
		for (const player of this.state.players.values()) {
			for (const id of player.selection.keys()) {
				if (!this.state.positions.get(id)?.visible) player.selection.delete(id);
			}
		}
	}

	private broadcastCursor(client: PrivateCommandRoomClient, point: CursorMessage['point']) {
		if (this.rules) return;
		const message: CursorMessage = { sessionId: client.sessionId, point };
		this.broadcast('cursor', message, { except: client });
	}

	onJoin(client: PrivateCommandRoomClient, options: JoinOptions, auth?: PrivateRoomAuth) {
		if (this.starting || this.disposed) throw new ServerError(409, 'Room starting');
		if (!auth) {
			throw new ServerError(401, 'Missing private room auth');
		}

		if (options.privateRoomId !== this.privateRoomId || auth.privateRoomId !== this.privateRoomId) {
			throw new ServerError(403, 'Invalid private room');
		}
		if (
			this.passwordHash &&
			!verifyPassword(normalizePassword(options.password), this.passwordHash)
		) {
			throw new ServerError(403, 'Invalid room password');
		}

		const previousSessionId = this.sessionIdForUser(auth.userId);
		if (this.state.phase === 'playing' && !previousSessionId) {
			throw new ServerError(403, 'Playtest already started');
		}

		client.auth = auth;
		if (previousSessionId && previousSessionId !== client.sessionId) {
			if (this.queue?.saving) throw new ServerError(409, 'Saving move');
			this.queue?.cancel(previousSessionId);
			const previous = this.clients.find((peer) => peer.sessionId === previousSessionId);
			if (previous) {
				previous.view = new StateView();
				previous.leave();
			}
			this.movePlayerSession(previousSessionId, client.sessionId);
		}
		super.onJoin(client, options);
		if (this.publication) this.assignView(client);
	}

	onLeave(client: PrivateCommandRoomClient) {
		this.startup?.abort();
		this.queue?.cancel(client.sessionId);
		this.state.players.get(client.sessionId)?.selection.clear();
		this.releaseDragLocks(client.sessionId);
		if (this.state.phase === 'playing' || this.savingStart) {
			this.broadcastCursor(client, null);
			void this.onLobbyChanged();
			return;
		}

		super.onLeave(client);
	}

	async onDrop(client: PrivateCommandRoomClient) {
		this.startup?.abort();
		this.queue?.cancel(client.sessionId);
		this.state.players.get(client.sessionId)?.selection.clear();
		this.releaseDragLocks(client.sessionId);
		if (this.state.phase === 'playing') this.broadcastCursor(client, null);
		try {
			await this.allowReconnection(client, PRIVATE_ROOM_RECONNECTION_SECONDS);
		} catch {
			// Reconnection window expired.
		}
	}

	protected async prepareStart() {
		if (!this.publication) return true;
		const players = Array.from(this.state.players.values());
		const roster = players.map((p) => p.userId);
		const names = players.map((p) => p.name);
		const seed = opaqueId();
		const controller = (this.startup = new AbortController());
		try {
			const execution = await executor(this.publication, roster.length, seed).initialize(
				controller.signal
			);
			if (
				!execution ||
				controller.signal.aborted ||
				this.disposed ||
				!players.every(
					(p) =>
						p.ready &&
						this.state.players.get(p.id) === p &&
						this.clients.some((client) => client.sessionId === p.id)
				)
			)
				throw new Error('Roster changed');
			const rules = projection(this.publication.setup, this.state);
			const apply = rules.stage(execution);
			const match = { roster, names, seed, execution };
			this.savingStart = true;
			await saveMatch(this.roomId, this.fence, null, match);
			this.durable = true;
			if (this.disposed) return false;
			try {
				apply();
				this.install(rules, match);
			} catch {
				this.rebuild(match);
			}
			return true;
		} catch {
			if (this.savingStart) {
				// Ambiguous database outcome: recovery must read the fenced row.
				this.durable = true;
				this.patchRate = null;
				void this.disconnect();
				return false;
			}
			for (const player of this.state.players.values()) player.ready = false;
			this.broadcast('rules:unavailable');
			return false;
		} finally {
			this.startup = undefined;
			this.savingStart = false;
		}
	}

	private install(rules: ReturnType<typeof projection>, match: Parameters<typeof saveMatch>[3]) {
		const { roster, names, seed } = match;
		this.seats = new Map(roster.map((id, index) => [id, String(index)]));
		this.rules = rules;
		for (const client of this.clients) this.assignView(client);
		this.queue = submissions(rules, {
			move: executor(this.publication, roster.length, seed).move,
			save: (base, execution) =>
				saveMatch(this.roomId, this.fence, base, { roster, names, seed, execution }),
			broadcast: () => {
				this.broadcastPatch();
				if (rules.execution.checkpoint.state.ctx.gameover !== undefined) this.autoDispose = true;
			},
			recover: (execution) => {
				if (this.disposed) return;
				if (!execution) {
					// The conditional write failed or its outcome is unknown. A
					// fenced owner must not issue another patch.
					this.patchRate = null;
					void this.disconnect();
					return;
				}
				try {
					this.rebuild({ roster, names, seed, execution });
				} catch {
					this.patchRate = null;
					void this.disconnect();
				}
			}
		});
	}

	private rebuild(match: Parameters<typeof saveMatch>[3]) {
		// New schema graph => new encoder and full, seat-filtered snapshots.
		// Do not send deltas referencing the previous graph to existing clients.
		for (const client of [...this.clients]) {
			client.view = new StateView();
			client.leave();
		}
		const state = new BoardGameRoomState();
		state.roomName = this.state.roomName;
		state.minPlayers = this.state.minPlayers;
		state.maxPlayers = this.state.maxPlayers;
		this.state = state;
		match.roster.forEach((userId, index) => {
			const player = new Player(opaqueId(), match.names[index], userId);
			player.colorIndex = index;
			player.ready = true;
			state.players.set(player.id, player);
		});
		const rules = projection(this.publication.setup, state);
		rules.stage(match.execution)();
		this.install(rules, match);
		state.phase = 'playing';
	}

	onDispose() {
		this.disposed = true;
		this.startup?.abort();
		this.queue?.close();
		const finished = this.rules?.execution.checkpoint.state.ctx.gameover !== undefined;
		if (this.fence && (!this.durable || finished) && !this.savingStart)
			void endMatch(this.roomId, this.fence).catch(() => {});
		super.onDispose();
	}

	async onLobbyChanged() {
		if (this.state.phase === 'playing') {
			// Participant access is enforced by userId after start; extra transport seats allow rejoin
			// to replace stale sessions or reconnection reservations.
			this.maxClients = MAX_PLAYERS;
			this.autoDispose = this.rules?.execution.checkpoint.state.ctx.gameover !== undefined;
		}
		await this.updateListingMetadata();
	}

	private sessionIdForUser(userId: string) {
		for (const [sessionId, player] of this.state.players.entries()) {
			if (player.userId === userId) return sessionId;
		}

		return null;
	}

	private movePlayerSession(previousSessionId: string, nextSessionId: string) {
		const player = this.state.players.get(previousSessionId);
		if (!player) return;

		this.state.players.delete(previousSessionId);
		player.selection.clear();
		player.id = nextSessionId;
		this.state.players.set(nextSessionId, player);

		this.replaceSession(previousSessionId, nextSessionId);
	}

	private async updateListingMetadata() {
		const playerCount = this.state.players.size;
		await this.setMetadata({
			privateRoomId: this.privateRoomId,
			playtestId: this.playtestId,
			roomName: this.state.roomName,
			phase: this.state.phase,
			playerCount,
			minPlayers: this.state.minPlayers,
			maxPlayers: this.state.maxPlayers,
			isFull: playerCount >= this.state.maxPlayers,
			hasPassword: Boolean(this.passwordHash)
		});
	}
}
