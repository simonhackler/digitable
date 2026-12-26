import { getStateCallbacks, type Room } from '@colyseus/sdk';
import type { SchemaCallbackProxy } from '@colyseus/schema';
import type { BoardGameRoomState } from 'boardgame-server/src/sync/schema/MyRoomState';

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
	onRejected(handler: () => void): () => void;
	destroy(): void;
}

export function multiplayer(room: PlayRoom): TableConnection {
	return {
		sessionId: room.sessionId,
		get state() {
			return room.state;
		},
		callbacks: getStateCallbacks(room),
		send: (type, payload) => room.send(type, payload),
		subscribe(change, reset) {
			room.onStateChange(change);
			room.onDrop(reset);
			return () => {
				room.onStateChange.remove(change);
				room.onDrop.remove(reset);
			};
		},
		onRejected: (handler) => room.onMessage('rules:rejected', handler),
		destroy: () => void room.leave()
	};
}
