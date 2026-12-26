import { type AuthContext, type Client, ServerError } from 'colyseus';
import { verifyAndConsumeGameTicket } from '@svg-table/db/tickets';
import { getPlaytestSetup } from '@svg-table/db/private-rooms';

import { games } from '@svg-table/table/games';
import type { createRules } from '../rules/index.mjs';
import { CommandRoom } from './command-room';
import { isFiniteCoordinate } from './layout-state';
import type { CursorMessage, RoomPhase } from '../sync/schema/MyRoomState';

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
	private password = '';
	private startRules?: (numPlayers: number) => ReturnType<typeof createRules>;
	private rules?: ReturnType<typeof createRules>;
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
		const setup = await getPlaytestSetup(this.playtestId, this.privateRoomId);
		if (!setup) throw new ServerError(403, 'Invalid playtest room');
		const { rules } = setup;
		const game = rules && games[rules.gameId];
		if (rules && !game) throw new ServerError(400, 'Unknown rules game. Republish this playtest.');
		const minPlayers = game?.minPlayers ?? requirePlayerLimit(options.minPlayers, 'minPlayers');
		const maxPlayers = game?.maxPlayers ?? requirePlayerLimit(options.maxPlayers, 'maxPlayers');
		if (maxPlayers < minPlayers) {
			throw new ServerError(400, 'maxPlayers must be greater than or equal to minPlayers');
		}
		const roomName = normalizeRoomName(options.roomName);
		this.password = normalizePassword(options.password);
		this.maxClients = maxPlayers;

		super.onCreate();
		this.state.phase = 'lobby';
		this.state.roomName = roomName;
		this.state.minPlayers = minPlayers;
		this.state.maxPlayers = maxPlayers;
		if (rules) {
			const { createRules } = await import('../rules/index.mjs');
			this.startRules = (numPlayers) => createRules(rules, numPlayers, this.state);
			// Only the lobby command is shared. In particular, never accept client init.
			for (const key of this.roomCommands.keys()) {
				if (key !== 'ready') this.roomCommands.delete(key);
			}
			this.onMessage('rules:move', (client, request: unknown) => {
				const seat = this.seatFor(client);
				if (!this.rules || !seat) return;
				if (!this.rules.submit(seat, request, client.sessionId)) {
					client.send('rules:rejected');
					return;
				}
				this.broadcastPatch();
			});
			return this.updateListingMetadata();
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
		client.view = seat && this.rules?.views.get(seat);
	}

	onReconnect(client: PrivateCommandRoomClient) {
		if (!this.rules) return;
		this.assignView(client);
		if (!client.view) throw new ServerError(403, 'Seat has been replaced');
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
		if (!auth) {
			throw new ServerError(401, 'Missing private room auth');
		}

		if (options.privateRoomId !== this.privateRoomId || auth.privateRoomId !== this.privateRoomId) {
			throw new ServerError(403, 'Invalid private room');
		}
		if (this.password && normalizePassword(options.password) !== this.password) {
			throw new ServerError(403, 'Invalid room password');
		}

		const previousSessionId = this.sessionIdForUser(auth.userId);
		if (this.state.phase === 'playing' && !previousSessionId) {
			throw new ServerError(403, 'Playtest already started');
		}

		client.auth = auth;
		if (previousSessionId && previousSessionId !== client.sessionId) {
			const previous = this.clients.find((peer) => peer.sessionId === previousSessionId);
			if (previous) {
				previous.view = undefined;
				previous.leave();
			}
			this.movePlayerSession(previousSessionId, client.sessionId);
		}
		super.onJoin(client, options);
		if (this.startRules) this.assignView(client);
	}

	onLeave(client: PrivateCommandRoomClient) {
		this.state.players.get(client.sessionId)?.selection.clear();
		this.releaseDragLocks(client.sessionId);
		if (this.state.phase === 'playing') {
			this.broadcastCursor(client, null);
			void this.onLobbyChanged();
			return;
		}

		super.onLeave(client);
	}

	async onDrop(client: PrivateCommandRoomClient) {
		this.state.players.get(client.sessionId)?.selection.clear();
		this.releaseDragLocks(client.sessionId);
		if (this.state.phase === 'playing') this.broadcastCursor(client, null);
		try {
			await this.allowReconnection(client, PRIVATE_ROOM_RECONNECTION_SECONDS);
		} catch {
			// Reconnection window expired.
		}
	}

	async onLobbyChanged() {
		if (this.state.phase === 'playing') {
			if (this.startRules && !this.rules) {
				const players = Array.from(this.state.players.values());
				this.seats = new Map(players.map((player, index) => [player.userId, String(index)]));
				this.rules = this.startRules(players.length);
				for (const client of this.clients) this.assignView(client);
			}
			// Participant access is enforced by userId after start; extra transport seats allow rejoin
			// to replace stale sessions or reconnection reservations.
			this.maxClients = MAX_PLAYERS;
			this.autoDispose = false;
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
			hasPassword: Boolean(this.password)
		});
	}
}
