import { Container, Graphics } from 'pixi.js';
import type { BoardGameItemNew, VisualRect } from '$lib/pixi/item';
import { screenPose, type VisualPose } from './animations/visual-pose';

type BorderStyle = {
	alpha: number;
	color: number;
	width: number;
	zIndex: number;
};

const hoverBorderStyle: BorderStyle = {
	alpha: 0.72,
	color: 0xd97706,
	width: 1,
	zIndex: 9998
};

const selectionBorderStyle: BorderStyle = {
	alpha: 1,
	color: 0x3b82f6,
	width: 3,
	zIndex: 9999
};

export class SelectionManager {
	readonly remoteLayer = new Container({ label: 'Remote selections', eventMode: 'none' });
	private remoteBorders = new Map<
		BoardGameItemNew,
		{ colors: string[]; border: Graphics; bounds: VisualRect }
	>();
	onChange?: () => void;
	private selectedItems = new Set<BoardGameItemNew>();
	private selectionBorders = new Map<BoardGameItemNew, Graphics>();
	private hoveredItem: BoardGameItemNew | null = null;
	private hoverBorder: Graphics | null = null;

	highlightTargets(items: BoardGameItemNew[]) {
		const borders = Array.from(new Set(items), (item) =>
			this.createBorder(item, { alpha: 0.9, color: 0x14b8a6, width: 3, zIndex: 9997 })
		);
		return () => {
			for (const border of borders) {
				if (!border.destroyed) this.destroyBorder(border);
			}
		};
	}

	select(item: BoardGameItemNew) {
		if (this.selectedItems.has(item)) return;
		this.selectedItems.add(item);
		this.syncHoverBorder();
		this.selectionBorders.set(item, this.createBorder(item, selectionBorderStyle));
		this.onChange?.();
	}

	deselect(item: BoardGameItemNew) {
		if (!this.selectedItems.has(item)) return;
		this.selectedItems.delete(item);
		const border = this.selectionBorders.get(item);
		this.destroyBorder(border);
		this.selectionBorders.delete(item);
		this.syncHoverBorder();
		this.onChange?.();
	}

	selectOnly(item: BoardGameItemNew) {
		this.clear();
		this.select(item);
	}

	clear() {
		this.selectedItems.forEach((item) => this.deselect(item));
	}

	has(item: BoardGameItemNew): boolean {
		return this.selectedItems.has(item);
	}

	forEach(callback: (item: BoardGameItemNew) => void) {
		this.selectedItems.forEach(callback);
	}

	values(): IterableIterator<BoardGameItemNew> {
		return this.selectedItems.values();
	}

	get size(): number {
		return this.selectedItems.size;
	}

	get remoteSelectionIds() {
		return Array.from(this.remoteBorders.keys(), (item) => item.id);
	}

	setRemoteSelections(next: Map<BoardGameItemNew, string[]>) {
		for (const [item, { border }] of this.remoteBorders) {
			if (next.has(item)) continue;
			this.destroyBorder(border);
			this.remoteBorders.delete(item);
		}
		for (const [item, colors] of next) {
			const current = this.remoteBorders.get(item);
			if (
				current?.colors.length === colors.length &&
				colors.every((color, i) => current.colors[i] === color)
			)
				continue;
			const border = current?.border.clear() ?? this.remoteLayer.addChild(new Graphics());
			const bounds = item.contentLocalBounds();
			// Leave room for the local selection and hover outlines inside these rings.
			colors.forEach((color, index) => {
				const pad = 8 + index * 4;
				const width = bounds.width + 2 * pad;
				const height = bounds.height + 2 * pad;
				border
					.roundRect(-width / 2, -height / 2, width, height, pad + 4)
					.stroke({ color, width: 3 });
			});
			this.remoteBorders.set(item, { colors, border, bounds });
		}
	}

	// Follow the displayed pose even while the actual item is hidden by a flight.
	positionRemoteSelections(flightPose: (id: string) => VisualPose | undefined) {
		for (const [item, { border, bounds }] of this.remoteBorders) {
			border.visible = !item.destroyed && item.visible && !item.isInHand;
			if (!border.visible) continue;
			const current = flightPose(item.id) ?? screenPose(item.itemContainer, bounds);
			border.position.set(current.x, current.y);
			border.rotation = current.rotation;
			border.scale.set(current.width / bounds.width, current.height / bounds.height);
		}
	}

	setHover(item: BoardGameItemNew | null) {
		if (this.hoveredItem === item) return;

		this.destroyHoverBorder();
		this.hoveredItem = item;
		this.syncHoverBorder();
	}

	private syncHoverBorder() {
		const item = this.hoveredItem;
		if (!item || item.destroyed || this.selectedItems.has(item)) {
			this.destroyHoverBorder();
			return;
		}

		if (this.hoverBorder) return;
		this.hoverBorder = this.createBorder(item, hoverBorderStyle);
	}

	private destroyHoverBorder() {
		this.destroyBorder(this.hoverBorder);
		this.hoverBorder = null;
	}

	private createBorder(item: BoardGameItemNew, style: BorderStyle) {
		const b = item.contentLocalBounds();
		const edge = Math.min(b.width, b.height);
		const pad = Math.min(Math.max(edge * 0.015, 1.5), 4);
		const radius = Math.min(Math.max(edge * 0.05, 4), 12);

		const g = new Graphics();
		g.eventMode = 'none';
		g.zIndex = style.zIndex;
		g.roundRect(b.x - pad, b.y - pad, b.width + pad * 2, b.height + pad * 2, radius).stroke({
			width: style.width,
			color: style.color,
			alpha: style.alpha
		});

		item.itemContainer.addChild(g);
		return g;
	}

	private destroyBorder(border: Graphics | null | undefined) {
		border?.parent?.removeChild(border);
		border?.destroy();
	}
}
