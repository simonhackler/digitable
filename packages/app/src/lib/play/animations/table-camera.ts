import type { Application, Container } from 'pixi.js';
import type { Viewport } from 'pixi-viewport';
import type { Table } from '../../../routes/games/[gameName]/setup/table';
import { configureTableViewport, normalizeRotation } from '../table-surface';
import { easeOutCubic, type Animator } from './animator';

export function createTableCamera(
	app: Application,
	viewport: Viewport,
	table: Table,
	layers: [Container, ...Container[]],
	animator: Animator
) {
	const id = Symbol('table camera');
	const [board] = layers;
	for (const layer of layers) layer.pivot.set(table.table.width / 2, table.table.height / 2);

	let target = 0;
	function render(x: number, y: number, scale: number, angle: number) {
		for (const layer of layers) {
			layer.position.set(x, y);
			layer.scale.set(scale);
			layer.angle = angle;
		}
	}

	function fit() {
		animator.cancel(id);
		const center = configureTableViewport({ app, viewport, table, cameraRotation: target });
		render(center.x, center.y, 1, target);
		return center;
	}

	function rotate(delta: -90 | 0 | 90) {
		// Capture the displayed pose before interrupting an earlier turn. Keep the
		// target unwrapped so repeated presses continue through 360 in order.
		const angle = board.angle;
		const position = viewport.toScreen(board.position);
		const zoom = viewport.scale.x * board.scale.x;
		target = delta === 0 ? Math.round(angle / 360) * 360 : target + delta;

		// Fit once, then express the previous pose in the new viewport. This keeps
		// pan, zoom and hit testing live without rebuilding the clamp every frame.
		const center = fit();
		const from = viewport.toWorld(position);
		const scale = zoom / viewport.scale.x;
		const end = target;
		animator.start(id, {
			duration: 250,
			frame(progress) {
				const t = easeOutCubic(progress);
				render(
					from.x + (center.x - from.x) * t,
					from.y + (center.y - from.y) * t,
					scale + (1 - scale) * t,
					angle + (end - angle) * t
				);
			},
			dispose() {
				render(center.x, center.y, 1, end);
			}
		});
		return normalizeRotation(target);
	}

	return { fit, rotate };
}
