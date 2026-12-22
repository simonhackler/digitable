import type { Application } from 'pixi.js';
import type { BoardGameItemNew } from '$lib/pixi/item';
import type { VisualPose } from './animations/visual-pose';
import { playerColor } from './player-color';
import type { PlayRoom } from './room-types';
import type { SelectionManager } from './SelectionManager';

export function connectPlaySelections(
	room: PlayRoom,
	app: Application,
	items: ReadonlyMap<string, BoardGameItemNew>,
	selection: SelectionManager,
	flightPose: (id: string) => VisualPose | undefined
) {
	let sent = new Set<string>();
	let dirty = true;

	function sync() {
		const { players, positions } = room.state;
		const remote = new Map<BoardGameItemNew, string[]>();
		for (const [sessionId, player] of players) {
			if (sessionId === room.sessionId || !player.selection.size) continue;
			const color = playerColor(player.colorIndex);
			for (const id of player.selection.keys()) {
				const item = items.get(id);
				if (!item || !positions.get(id)?.visible) continue;
				const colors = remote.get(item) ?? [];
				colors.push(color);
				remote.set(item, colors);
			}
		}
		selection.setRemoteSelections(remote);

		const next = new Set<string>();
		for (const item of selection.values()) {
			// A dragged hand card isn't public until the server confirms the play.
			if (item.isInHand) continue;
			if (positions.get(item.id)?.visible) next.add(item.id);
			// Another player drew or stacked a previously public selection.
			else if (sent.has(item.id)) selection.deselect(item);
		}
		if (next.size === sent.size && [...next].every((id) => sent.has(id))) return;
		room.send('selection', [...next]);
		sent = next;
	}

	function update() {
		if (!room.connection.isOpen || !room.state.players) return;
		if (dirty) {
			sync();
			dirty = false;
		}
		selection.positionRemoteSelections(flightPose);
	}

	function reset() {
		sent.clear();
		selection.clear();
		selection.setRemoteSelections(new Map());
	}

	// Coalesce selectOnly, marquee and other multi-item changes into one update.
	function invalidate() {
		dirty = true;
	}
	selection.onChange = invalidate;
	room.onStateChange(invalidate);
	room.onDrop(reset);
	room.onLeave(reset);
	app.ticker.add(update);
	return () => {
		selection.onChange = undefined;
		room.onStateChange.remove(invalidate);
		room.onDrop.remove(reset);
		room.onLeave.remove(reset);
		app.ticker.remove(update);
		reset();
	};
}
