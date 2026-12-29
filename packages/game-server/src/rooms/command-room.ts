import { type Client, Room, logger } from '@colyseus/core';
import { StateView } from '@colyseus/schema';
import { randomUUID } from 'crypto';
import type { TableState } from '@svg-table/table';
import {
	applyFreeform,
	releaseDragLocks,
	removePlayer,
	replaceSession,
	type FreeformCommand
} from '@svg-table/table/freeform';
import { tableFromInit } from '@svg-table/table/setup';

import { BoardGameRoomState, Player } from '../sync/schema/MyRoomState';
import { validateGameInitializationPayload } from './layout-state';
import { projectTable } from '../sync/project-table';
import { Command, Dispatcher } from '../command';
import { StrokeCreateCommand, StrokeDeleteCommand } from './stroke-commands';

type CommandRoomOptions<Metadata = Record<string, unknown>, Auth = unknown> = {
	state: BoardGameRoomState;
	metadata: Metadata;
	client: Client<{ auth: Auth }>;
};

export class CommandRoom<Metadata = Record<string, unknown>, Auth = unknown> extends Room<
	CommandRoomOptions<Metadata, Auth>
> {
	table?: TableState;
	readonly freeform = new StateView();
	dispatcher = new Dispatcher<Room<{ state: BoardGameRoomState }>>(this);
	roomCommands = new Map<string, new () => Command<CommandRoom, unknown>>([
		['ready', ReadyCommand],
		['init', InitCommand],
		['flip', tableCommand('flip')],
		['rotate', tableCommand('rotate')],
		['move', tableCommand('move')],
		['moveend', tableCommand('moveend')],
		['draw', tableCommand('draw')],
		['play', tableCommand('play')],
		['stack', tableCommand('stack')],
		['shuffle', tableCommand('shuffle')],
		['strokeCreate', StrokeCreateCommand],
		['strokeDelete', StrokeDeleteCommand]
	]);

	onCreate(_options?: unknown) {
		logger.info('CommandRoom created');
		// Local tables have no playtest metadata. Keep them out of the
		// lobby's initial query as well as its realtime updates.
		if (this.roomName === 'my_room') void this.setMatchmaking({ unlisted: true });
		this.state = new BoardGameRoomState();
		this.freeform.add(this.state.components);
		this.freeform.add(this.state.positions);
		this.freeform.add(this.state.flippable);
		this.state.phase = 'playing';
		this.onMessage('cmd', (client, message) => {
			if (
				!this.state.players.has(client.sessionId) ||
				!message ||
				typeof message.commandType !== 'string' ||
				!message.payload ||
				typeof message.payload !== 'object' ||
				Array.isArray(message.payload)
			)
				return;
			const CommandClass = this.roomCommands.get(message.commandType);
			if (CommandClass) {
				this.dispatcher.dispatch(new CommandClass(), {
					...message.payload,
					sessionId: client.sessionId
				});
			}
		});
	}

	onJoin(client: Client, _options: unknown, _auth?: unknown) {
		client.view = this.freeform;
		logger.info('Client joined:', client.sessionId);
		this.dispatcher.dispatch(new OnJoinCommand(), {
			sessionId: client.sessionId,
			name: playerNameFromAuth(client.auth),
			userId: playerUserIdFromAuth(client.auth)
		});
	}

	onLeave(client: Client) {
		this.removePlayer(client.sessionId);
	}

	onDispose() {
		this.dispatcher.stop();
	}

	protected removePlayer(sessionId: string) {
		this.state.players.delete(sessionId);
		if (this.table) {
			removePlayer(this.table, sessionId);
			projectTable(this.table, this.state, this.freeform);
		}
		void this.onLobbyChanged();
	}

	protected releaseDragLocks(sessionId: string) {
		if (!this.table) return;
		releaseDragLocks(this.table, sessionId);
		projectTable(this.table, this.state, this.freeform);
	}

	protected replaceSession(previous: string, next: string) {
		if (!this.table) return;
		replaceSession(this.table, previous, next);
		projectTable(this.table, this.state, this.freeform);
	}

	async onLobbyChanged() {}

	starting = false;
	protected async prepareStart() {
		return true;
	}

	async tryStartGame() {
		if (this.state.phase !== 'lobby' || this.starting) return;

		const players = Array.from(this.state.players.values());
		const hasEnoughPlayers = players.length >= this.state.minPlayers;
		const allReady = players.length > 0 && players.every((player) => player.ready);
		if (!hasEnoughPlayers || !allReady) return;

		this.starting = true;
		try {
			if (!(await this.prepareStart())) return;
			this.state.phase = 'playing';
			await this.onLobbyChanged();
		} finally {
			this.starting = false;
		}
	}
}

function playerNameFromAuth(auth: unknown) {
	if (!auth || typeof auth !== 'object' || !('name' in auth)) return 'Player';

	const name = String(auth.name).trim().replace(/\s+/g, ' ').slice(0, 80);
	return name || 'Player';
}

function playerUserIdFromAuth(auth: unknown) {
	if (!auth || typeof auth !== 'object' || !('userId' in auth)) return '';

	return String(auth.userId);
}

export class OnJoinCommand extends Command<
	CommandRoom,
	{ sessionId: string; name: string; userId: string }
> {
	execute({ sessionId, name, userId } = this.payload) {
		if (this.state.players.has(sessionId)) return;
		const player = new Player(sessionId, name, userId);
		// Keep the slot on the player so replacing a session never changes colors.
		const used = new Set(Array.from(this.state.players.values(), (member) => member.colorIndex));
		while (used.has(player.colorIndex)) player.colorIndex++;
		this.state.players.set(sessionId, player);
		void this.room.onLobbyChanged();
	}
}

export class ReadyCommand extends Command<CommandRoom, { sessionId: string }> {
	execute(payload: this['payload']) {
		const player = this.state.players.get(payload.sessionId);
		if (!player) return;
		player.ready = !player.ready;
		return this.room.tryStartGame();
	}

	validate(payload: this['payload']) {
		if (this.state.phase !== 'lobby' || this.room.starting) return false;
		return this.state.players.has(payload.sessionId);
	}
}

export class InitCommand extends Command<CommandRoom> {
	execute(payload: unknown) {
		if (
			this.state.phase !== 'playing' ||
			this.room.table ||
			!validateGameInitializationPayload(payload)
		)
			return;
		if (!payload.layoutNodes?.length && !payload.tableItems?.length && !payload.stacks?.length)
			return;
		this.room.table = tableFromInit(payload, randomUUID);
		projectTable(this.room.table, this.state, this.room.freeform);
	}
}

function tableCommand(command: FreeformCommand) {
	return class extends Command<CommandRoom, Record<string, unknown> & { sessionId: string }> {
		execute(payload: this['payload']) {
			const table = this.room.table;
			if (table && applyFreeform(table, command, payload, randomUUID))
				projectTable(table, this.state, this.room.freeform);
		}
	};
}
