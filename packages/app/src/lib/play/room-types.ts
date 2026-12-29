import { CloseCode, getStateCallbacks, type Room } from '@colyseus/sdk';
import type { SchemaCallbackProxy } from '@colyseus/schema';
import type { BoardGameRoomState } from 'boardgame-server/src/sync/schema/MyRoomState';
import { setPlaytestReconnectToken } from './playtest-room-helpers';
import { RulesSubmissions, type Accepted, type Rejected } from './rules-submissions.svelte';

export type PlayRoom = Room<unknown, BoardGameRoomState>;
export type LobbyRoom = Room<unknown, unknown>;

export interface TablePresenter {
	settled(): Promise<void>;
	enter(): Promise<void>;
	leave(): Promise<void>;
}

export interface TableConnection {
	readonly sessionId: string;
	readonly state: BoardGameRoomState;
	readonly callbacks: SchemaCallbackProxy<BoardGameRoomState>;
	send(type: string, payload: unknown): void;
	subscribe(change: () => void, reset: () => void, presenter?: TablePresenter): () => void;
	readonly submissions: RulesSubmissions;
	destroy(): void;
}

export function multiplayer(room: PlayRoom, rulesRoomId?: string): TableConnection {
	const submissions = new RulesSubmissions(
		(request) => {
			// The SDK buffers offline sends and replays them on reconnect.
			if (!room.connection.isOpen || room.reconnection.isReconnecting) {
				submissions.reset();
				return;
			}
			room.send('rules:move', request);
		},
		() => room.connection.close(CloseCode.MAY_TRY_RECONNECT)
	);
	return {
		submissions,
		sessionId: room.sessionId,
		get state() {
			return room.state;
		},
		callbacks: getStateCallbacks(room),
		send: (type, payload) => room.send(type, payload),
		subscribe(change, reset) {
			if (!rulesRoomId) {
				room.onStateChange(change);
				room.onDrop(reset);
				return () => {
					room.onStateChange.remove(change);
					room.onDrop.remove(reset);
				};
			}
			room.reconnection.minUptime = 0;
			const drop = () => {
				submissions.reset();
				reset();
			};
			const leave = () => submissions.reset('closed');
			const view = () => {
				const record = room.state.seats.values().next().value;
				if (!record) return;
				// The SDK rotates its token after onReconnect, before the snapshot.
				if (submissions.status === 'reconnecting')
					setPlaytestReconnectToken(rulesRoomId, room.roomId, room.reconnectionToken);
				submissions.view(record.revision);
			};
			const update = () => {
				if (room.reconnection.isReconnecting || !room.connection.isOpen) return;
				change();
				view();
			};
			room.onStateChange(update);
			room.onDrop(drop);
			room.onLeave(leave);
			const accepted = room.onMessage<Accepted>('rules:accepted', (outcome) =>
				submissions.accept(outcome)
			);
			const rejected = room.onMessage<Rejected>('rules:rejected', (outcome) => {
				if (submissions.reject(outcome)) change();
			});
			if (room.reconnection.isReconnecting) drop();
			else if (!room.connection.isOpen) leave();
			else view();
			return () => {
				room.onStateChange.remove(update);
				room.onDrop.remove(drop);
				room.onLeave.remove(leave);
				accepted();
				rejected();
			};
		},
		destroy() {
			submissions.reset('closed');
			void room.leave();
		}
	};
}
