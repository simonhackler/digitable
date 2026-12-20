import { Point, type Application, type Container } from 'pixi.js';
import type { CursorMessage } from 'boardgame-server/src/rooms/schema/MyRoomState';
import { presenceColor } from '$lib/collaboration/project-presence';
import type { PlayRoom } from './room-types';

const UPDATE_MS = 50;
const HEARTBEAT_MS = 2_000;
const STALE_MS = 7_000;

export class PlayCursor {
	transform = $state<string | null>(null);
	readonly color: string;
	readonly name: string;
	readonly position: Point;
	readonly from: Point;
	readonly target: Point;
	updated = performance.now();

	constructor(player: { name: string; userId: string }, point: { x: number; y: number }) {
		this.name = player.name;
		this.color = presenceColor(player.userId);
		this.position = new Point(point.x, point.y);
		this.from = this.position.clone();
		this.target = this.position.clone();
	}
}

export function connectPlayCursors(
	room: PlayRoom,
	app: Application,
	board: Container,
	hand: Container,
	cursors: Map<string, PlayCursor>
) {
	const pointer = new Point();
	const screen = new Point();
	const local = new Point();
	let active = false;
	let sent: CursorMessage['point'] = null;
	let sampleAt = 0;
	let sentAt = 0;

	function track(event: PointerEvent) {
		if (!event.isPrimary || document.hidden) return;
		app.renderer.events.mapPositionToPoint(pointer, event.clientX, event.clientY);
		active = true;
	}

	function hide() {
		active = false;
		if (sent && room.connection.isOpen) room.send('cursor', null);
		sent = null;
	}

	function reset() {
		active = false;
		sent = null;
		cursors.clear();
	}

	const unsubscribe = room.onMessage<CursorMessage>('cursor', ({ sessionId, point }) => {
		const player = room.state.players.get(sessionId);
		if (!point || !player || sessionId === room.sessionId) {
			cursors.delete(sessionId);
			return;
		}
		const cursor = cursors.get(sessionId);
		if (!cursor) {
			cursors.set(sessionId, new PlayCursor(player, point));
			return;
		}
		cursor.from.copyFrom(cursor.position);
		cursor.target.copyFrom(point);
		cursor.updated = performance.now();
	});

	// Either camera can move while the pointer is stationary. Only table coordinates cross the wire.
	function update() {
		if (!room.connection.isOpen) return;
		const now = performance.now();
		if (active && now >= sampleAt) {
			sampleAt = now + UPDATE_MS;
			if (
				!app.screen.contains(pointer.x, pointer.y) ||
				hand.getBounds().containsPoint(pointer.x, pointer.y)
			) {
				hide();
			} else {
				const { x, y } = board.toLocal(pointer, undefined, local);
				if (sent?.x !== x || sent.y !== y || now - sentAt >= HEARTBEAT_MS) {
					sent = { x, y };
					sentAt = now;
					room.send('cursor', sent);
				}
			}
		}
		for (const [id, cursor] of cursors) {
			const elapsed = now - cursor.updated;
			if (elapsed > STALE_MS || !room.state.players.has(id)) {
				cursors.delete(id);
				continue;
			}
			const t = Math.min(1, elapsed / UPDATE_MS);
			const { from, target, position } = cursor;
			position.set(from.x + (target.x - from.x) * t, from.y + (target.y - from.y) * t);
			board.toGlobal(position, screen);
			cursor.transform = app.screen.contains(screen.x, screen.y)
				? `translate(${screen.x}px, ${screen.y}px)`
				: null;
		}
	}

	// Pixi also processes document-level moves over toolbars and dialogs.
	const controller = new AbortController();
	const { signal } = controller;
	app.canvas.addEventListener('pointermove', track, { signal });
	app.canvas.addEventListener('pointerdown', track, { signal });
	app.canvas.addEventListener('pointerleave', hide, { signal });
	app.canvas.addEventListener('pointercancel', hide, { signal });
	window.addEventListener('blur', hide, { signal });
	document.addEventListener('visibilitychange', hide, { signal });
	room.onDrop(reset);
	room.onLeave(reset);
	app.ticker.add(update);
	return () => {
		app.ticker.remove(update);
		controller.abort();
		room.onDrop.remove(reset);
		room.onLeave.remove(reset);
		unsubscribe();
		hide();
		cursors.clear();
	};
}
