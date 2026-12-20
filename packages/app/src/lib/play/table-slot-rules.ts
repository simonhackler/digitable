import type { TableSlot, Table } from '../../routes/games/[gameName]/setup/table';
import { rotatePoint } from './table-geometry';

export function tableSlotIsFixedLayout(slot: TableSlot): boolean {
	return slot.layout?.mode === 'horizontal-flex' || slot.layout?.mode === 'grid';
}

function pointInSlot(slot: TableSlot, point: { x: number; y: number }): boolean {
	const rotation = slot.rotation ?? 0;
	const slotCenter = { x: slot.x + slot.width / 2, y: slot.y + slot.height / 2 };
	const localPoint = rotatePoint(point, slotCenter, -rotation);
	return (
		localPoint.x >= slot.x &&
		localPoint.x <= slot.x + slot.width &&
		localPoint.y >= slot.y &&
		localPoint.y <= slot.y + slot.height
	);
}

export function findTableSlotAtPoint(
	table: Table,
	point: { x: number; y: number }
): TableSlot | null {
	return table.slots.find((slot) => pointInSlot(slot, point)) ?? null;
}

export function pointIsInsideTable(table: Table, point: { x: number; y: number }): boolean {
	return (
		point.x >= 0 && point.x <= table.table.width && point.y >= 0 && point.y <= table.table.height
	);
}
