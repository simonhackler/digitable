export type TablePresetId = 'two-player' | 'four-player' | 'six-player' | 'square' | 'custom';

export type TablePreset = {
	id: TablePresetId;
	name: string;
	width: number;
	height: number;
};

export type TablePlacement =
	| {
			id: string;
			type: 'deck';
			variable?: string;
			empty?: boolean;
			deckName: string;
			cardIds: string[];
			shuffle?: boolean;
			x: number;
			y: number;
			rotation: number;
			label: string;
	  }
	| {
			id: string;
			type: 'card';
			variable?: string;
			deckName: string;
			cardId: string;
			x: number;
			y: number;
			rotation: number;
			label: string;
	  };

export type TableSlotLayout =
	| { mode: 'free' }
	| {
			mode: 'horizontal-flex';
			visibleCount: number;
			gap: number;
			cardSize: 'content-card' | 'deck-card';
	  }
	| {
			mode: 'grid';
			rows: number;
			columns: number;
			gapX: number;
			gapY: number;
			cardSize: 'content-card' | 'deck-card';
	  };

export type TableSlotContent =
	| { type: 'deck'; deckName: string; cellIndex?: number; shuffle?: boolean }
	| { type: 'card'; deckName: string; cardId: string; cellIndex?: number };

export type TableSlot = {
	id: string;
	variable?: string;
	label: string;
	x: number;
	y: number;
	rotation?: number;
	width: number;
	height: number;
	acceptedDeckNames: string[];
	acceptedCardIds: string[];
	layout?: TableSlotLayout;
	contents?: TableSlotContent[];
};

export type Table = {
	version: 1;
	table: {
		presetId: TablePresetId;
		width: number;
		height: number;
	};
	placements: TablePlacement[];
	slots: TableSlot[];
};

export type LayoutNodeKind = 'table' | 'slot' | 'hand' | 'component' | 'stack' | 'group';
export type LayoutMode = 'free' | 'horizontal-flex' | 'grid' | 'stack' | 'hand';

export interface InitStackPayload {
	componentIds: string[];
}

export interface InitLayoutPayload {
	mode?: LayoutMode;
	maxChildren?: number;
	acceptedDeckNames?: string[];
	acceptedCardIds?: string[];
}

export interface InitLayoutNodePayload {
	id: string;
	kind: LayoutNodeKind;
	parentId?: string;
	componentId?: string;
	x: number;
	y: number;
	width?: number;
	height?: number;
	rotation?: number;
	visible?: boolean;
	locked?: boolean;
	layout?: InitLayoutPayload;
}

export interface InitTableItemPayload {
	id: string;
	empty?: boolean;
	type: 'card' | 'stack';
	componentIds: string[];
	x: number;
	y: number;
	parentId?: string;
	componentName?: string;
}

export interface InitGamePayload {
	stacks?: InitStackPayload[];
	tableItems?: InitTableItemPayload[];
	layoutNodes?: InitLayoutNodePayload[];
}
