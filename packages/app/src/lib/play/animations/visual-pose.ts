import type { Container, PointData } from 'pixi.js';

export type VisualPose = {
	x: number;
	y: number;
	width: number;
	height: number;
	rotation: number;
};

// Keep the oriented dimensions: an axis-aligned bounding box swaps them
// when the table camera rotates by a quarter turn.
export function screenPose(
	node: Container,
	size: { x?: number; y?: number; width: number; height: number }
): VisualPose {
	const matrix = node.getGlobalTransform();
	const centerX = (size.x ?? 0) + size.width / 2;
	const centerY = (size.y ?? 0) + size.height / 2;
	return {
		x: matrix.tx + matrix.a * centerX + matrix.c * centerY,
		y: matrix.ty + matrix.b * centerX + matrix.d * centerY,
		width: Math.hypot(matrix.a, matrix.b) * size.width,
		height: Math.hypot(matrix.c, matrix.d) * size.height,
		rotation: Math.atan2(matrix.b, matrix.a)
	};
}

export function interpolatePose(from: VisualPose, to: VisualPose, t: number): VisualPose {
	const delta = to.rotation - from.rotation;
	return {
		x: from.x + (to.x - from.x) * t,
		y: from.y + (to.y - from.y) * t,
		width: from.width + (to.width - from.width) * t,
		height: from.height + (to.height - from.height) * t,
		rotation: from.rotation + Math.atan2(Math.sin(delta), Math.cos(delta)) * t
	};
}

export function pointerRatio(pose: VisualPose | undefined, point: PointData) {
	if (!pose || !pose.width || !pose.height) return { x: 0.5, y: 0.5 };
	const dx = point.x - pose.x;
	const dy = point.y - pose.y;
	const cos = Math.cos(pose.rotation);
	const sin = Math.sin(pose.rotation);
	return {
		x: Math.max(0, Math.min(1, 0.5 + (dx * cos + dy * sin) / pose.width)),
		y: Math.max(0, Math.min(1, 0.5 + (dy * cos - dx * sin) / pose.height))
	};
}
