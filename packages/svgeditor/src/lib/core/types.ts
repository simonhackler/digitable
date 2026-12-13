import type { NodeId, Paint, Stroke, Vec2 } from '../crdt/model';
import type { SvgAttributeChange } from '../crdt/codec';

export type SvgString = string;

export type SvgCanvasConfig = {
	canvas_expansion?: number;
	dimensions?: [number, number];
	gridColor?: string;
	gridSnapping?: boolean;
	imgPath?: string;
	pageBorderSnapping?: boolean;
	showGrid?: boolean;
	showRulers?: boolean;
	show_outside_canvas?: boolean;
	snappingStep?: number;
	strict?: boolean;
	[key: string]: unknown;
};

export type ChangeSvgEmission = boolean | 'non-setup';

export type SvgCanvasBBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type Bounds = SvgCanvasBBox;

export type SvgInteractionKind = 'move' | 'resize' | 'rotate' | 'fill' | 'stroke';

export type SvgClaimDomain = 'transform' | 'geometry' | 'placement' | 'fill' | 'stroke' | 'path';

export type SvgClaim = {
	nodeId: NodeId;
	domain: SvgClaimDomain;
};

const SVG_INTERACTION_KINDS: SvgInteractionKind[] = ['move', 'resize', 'rotate', 'fill', 'stroke'];

const SVG_CLAIM_DOMAINS: SvgClaimDomain[] = [
	'transform',
	'geometry',
	'placement',
	'fill',
	'stroke',
	'path'
];

export function isSvgInteractionKind(value: unknown): value is SvgInteractionKind {
	return typeof value === 'string' && SVG_INTERACTION_KINDS.some((kind) => kind === value);
}

export function isSvgClaimDomain(value: unknown): value is SvgClaimDomain {
	return typeof value === 'string' && SVG_CLAIM_DOMAINS.some((domain) => domain === value);
}

export function svgInteractionClaimDomains(kind: SvgInteractionKind): SvgClaimDomain[] {
	if (kind === 'fill' || kind === 'stroke') return [kind];
	if (kind === 'resize') return ['geometry', 'transform'];
	return ['transform'];
}

export function svgInteractionClaims(kind: SvgInteractionKind, nodeIds: NodeId[]): SvgClaim[] {
	return nodeIds.flatMap((nodeId) =>
		svgInteractionClaimDomains(kind).map((domain) => ({ nodeId, domain }))
	);
}

export type SvgInteractionPreview =
	| { kind: 'move'; delta: Vec2; bounds?: Bounds }
	| { kind: 'resize'; baseBounds: Bounds; bounds: Bounds }
	| { kind: 'rotate'; angle: number; pivot: Vec2; bounds?: Bounds }
	| { kind: 'fill'; paint: Paint }
	| { kind: 'stroke'; stroke: Stroke };

export type RemoteSvgInteraction = {
	interactionId: string;
	nodeIds: NodeId[];
	claims: SvgClaim[];
	preview: SvgInteractionPreview;
	color?: string;
};

export type SvgInteractionEvent = RemoteSvgInteraction & {
	phase: 'start' | 'update' | 'commit' | 'cancel';
};

export type SvgElementJson =
	| string
	| {
			element: string;
			namespace?: string;
			attr?: Record<string, string | number>;
			children?: SvgElementJson[];
			curStyles?: boolean;
	  };

export type SvgElementJsonNode = Exclude<SvgElementJson, string>;

export type SvgCanvasRawApi = {
	addExtension?: (
		name: string,
		extInitFunc: (args: Record<string, unknown>) => unknown,
		opts?: { importLocale?: unknown }
	) => unknown | Promise<unknown>;
	addSVGElementsFromJson?: (data: SvgElementJson) => Element | Text | null;
	addToSelection?: (elems: Element[], showGrips?: boolean) => void;
	alignSelectedElements?: (type: string, relativeTo: string) => void;
	bind?: (event: string, callback: (...args: unknown[]) => void) => void;
	call?: (event: string, args: unknown[]) => void;
	changeSelectedAttribute?: (attr: string, val: string | number, elems?: Element[]) => void;
	changeSelectedAttributeNoUndo?: (attr: string, val: string | number, elems?: Element[]) => void;
	clear?: () => void;
	clearSelection?: (noUndo?: boolean) => void;
	cloneSelectedElements?: (x: number, y: number) => void;
	contentH?: number;
	contentW?: number;
	deleteSelectedElements?: () => void;
	getBold?: () => boolean;
	getBlur?: (elem: Element) => number | string;
	getFontFamily?: () => string;
	getFontSize?: () => number;
	getItalic?: () => boolean;
	getMode: () => string;
	getOpacity?: () => number;
	getRotationAngle?: (elem?: Element, toRadians?: boolean) => number;
	getSelectedElements?: () => Element[];
	getStarted?: () => boolean;
	getStrokedBBox?: (elems: Element[]) => SvgCanvasBBox | null;
	getSvgContent?: () => SVGSVGElement;
	getSvgRoot?: () => SVGSVGElement;
	getSvgString: () => string;
	getZoom: () => number;
	getNextId?: () => string;
	moveSelectedElements?: (
		dx: number | number[],
		dy: number | number[],
		undoable?: boolean,
		snapToPageBorder?: boolean
	) => void;
	selectAllInCurrentLayer?: () => void;
	selectOnly?: (elems: Element[], showGrips?: boolean) => void;
	setBold?: (val: boolean) => void;
	setBlur?: (value: number, complete?: boolean) => void;
	setBlurNoUndo?: (value: number) => void;
	setConfig?: (opts: SvgCanvasConfig) => void;
	setFontFamily?: (val: string) => void;
	setFontSize?: (val: number) => void;
	setHref?: (elem: Element, href: string) => void;
	setItalic?: (val: boolean) => void;
	setMode: (name: string) => void;
	setOpacity?: (value: number) => void;
	setRectRadius?: (value: number) => void;
	setResolution?: (width: number | string, height: number | string) => boolean;
	setRotationAngle?: (value: number, preventUndo?: boolean) => void;
	setSvgString: (xmlString: string, preventUndo?: boolean) => boolean;
	setTextContent?: (text: string) => void;
	setZoom: (zoomLevel: number) => void;
	textActions?: {
		getCurrentTextElement?: () => Element | null;
		setCursor?: (index?: number) => void;
		setMultilineInputElem?: (elem: HTMLTextAreaElement) => void;
	};
	undoMgr?: {
		beginUndoableChange?: (attrName: string, elems: Element[]) => void;
		finishUndoableChange?: () => {
			apply: HistoryCommand['apply'];
			elements: HistoryCommand['elements'];
			getText: HistoryCommand['getText'];
			isEmpty: () => boolean;
			type: HistoryCommand['type'];
			unapply: HistoryCommand['unapply'];
		};
		addCommandToHistory?: (command: {
			apply: (handler?: {
				handleHistoryEvent?: (eventType: string, command: unknown) => void;
			}) => void;
			elements: () => Element[];
			getText: () => string;
			type: () => string;
			unapply: (handler?: {
				handleHistoryEvent?: (eventType: string, command: unknown) => void;
			}) => void;
		}) => void;
		getNextRedoCommandText?: () => string;
		getNextUndoCommandText?: () => string;
		getRedoStackSize?: () => number;
		getUndoStackSize?: () => number;
		redo?: () => void;
		resetUndoStack?: () => void;
		undo?: () => void;
	};
	unbind?: (event: string, callback: (...args: unknown[]) => void) => void;
	updateCanvas?: (width: number, height: number) => { x: number; y: number } | void;
};

export type ElementTreeNode = {
	id: string;
	tagName: string;
	label: string;
	parentId: string | null;
	depth: number;
	children: ElementTreeNode[];
	isGroup: boolean;
	isExpanded?: boolean;
	isHidden?: boolean;
	isLocked?: boolean;
	elementRef?: Element;
};

export type ElementMovePosition =
	| { type: 'before'; siblingId?: string }
	| { type: 'after'; siblingId?: string }
	| { type: 'inside' };

export type EditorMode =
	| 'select'
	| 'rect'
	| 'circle'
	| 'ellipse'
	| 'line'
	| 'text'
	| 'textmultiline'
	| 'path'
	| 'fhpath'
	| 'image'
	| string;

export type EditorErrorCode = 'INIT_FAILED' | 'LOAD_FAILED' | 'CONFIG_ERROR';

export type EditorError = {
	code: EditorErrorCode;
	message: string;
	cause?: unknown;
};

export type SvgEditorApi = {
	loadSvg(svg: string, opts?: { preventUndo?: boolean; center?: boolean }): boolean;
	applySvgProjection(svg: string, opts?: { center?: boolean }): boolean;
	getSvg(): string;
	setResolution(width: number, height: number): boolean;

	setMode(mode: EditorMode): void;
	getMode(): EditorMode;

	clear(): void;
	deleteSelection(): void;
	duplicateSelection(opts?: { dx?: number; dy?: number }): string[];

	zoomIn(): void;
	zoomOut(): void;
	setZoom(value: number): void;
	getZoom(): number;

	setFill(color: string): void;
	setStroke(color: string): void;
	setStrokeWidth(value: number): void;
	getSelectionRotation(): number;
	setSelectionRotation(value: number): void;
	beginColorInteraction(kind: 'fill' | 'stroke'): boolean;
	updateColorInteraction(
		preview: Extract<SvgInteractionPreview, { kind: 'fill' | 'stroke' }>
	): boolean;
	commitColorInteraction(
		preview?: Extract<SvgInteractionPreview, { kind: 'fill' | 'stroke' }>
	): boolean;
	cancelInteraction(): boolean;
	setRemoteInteractions(interactions: RemoteSvgInteraction[], blockedClaims?: SvgClaim[]): void;
	isInteractionBlocked(kind: SvgInteractionKind, nodeIds?: NodeId[]): boolean;
	getFontSize(): number;
	setFontSize(value: number): void;
	getFontFamily(): string;
	setFontFamily(value: string): void;
	getBold(): boolean;
	setBold(value: boolean): void;
	getItalic(): boolean;
	setItalic(value: boolean): void;

	focusTextInput(): void;
	refreshLayout(opts?: { center?: boolean }): void;

	getGridSettings(): {
		show: boolean;
		snapping: boolean;
		pageBorderSnapping: boolean;
		step: number;
		color: string;
	};
	setGridVisible(show: boolean): void;
	setGridSnapping(enabled: boolean): void;
	setPageBorderSnapping(enabled: boolean): void;
	setSnappingStep(step: number): void;
	setGridColor(color: string): void;
	getRulerSettings(): {
		show: boolean;
	};
	setRulersVisible(show: boolean): void;

	undo(): void;
	redo(): void;
	getUndoStackSize(): number;
	getRedoStackSize(): number;
	getNextUndoCommandText(): string;
	getNextRedoCommandText(): string;

	getElementTree(): ElementTreeNode[];
	getElementById(id: string): Element | null;
	insertSvgElement(
		data: SvgElementJsonNode,
		opts?: { selectId?: string; historyLabel?: string }
	): string | null;
	updateSvgElement(
		id: string,
		data: SvgElementJsonNode,
		opts?: { select?: boolean; historyLabel?: string }
	): boolean;
	updateElementAttributes(
		id: string,
		attributes: Record<string, string | null>,
		opts?: { select?: boolean; historyLabel?: string }
	): boolean;
	removeElementById(id: string, opts?: { historyLabel?: string }): boolean;
	insertImage(
		href: string,
		opts?: { width?: number; height?: number; attributes?: Record<string, string> }
	): string | null;
	selectElementById(id: string, opts?: { add?: boolean }): void;
	setSelectedImageHref(href: string, opts?: { attributes?: Record<string, string> }): boolean;
	moveElement(
		elementId: string,
		targetParentId: string | null,
		position: ElementMovePosition
	): void;
	setElementHidden(id: string, hidden: boolean): void;
	setElementLocked(id: string, locked: boolean): void;
	setElementName(id: string, name: string): void;

	destroy(): void;

	_unsafe?: {
		rawCanvas(): SvgCanvasRawApi | null;
	};
};

export type ReadyEvent = {
	api: SvgEditorApi;
};

export type ChangeEvent = {
	svg?: string;
	attributes?: SvgAttributeChange[];
	source: 'user' | 'external';
};

export type SelectionChangeEvent = {
	selectedElements: Element[];
	multiselect: boolean;
};

export type ModeChangeEvent = {
	mode: EditorMode;
};

export type ErrorEvent = EditorError;

type HistoryCommand = {
	apply: (handler?: { handleHistoryEvent?: (eventType: string, command: unknown) => void }) => void;
	elements: () => Element[];
	getText: () => string;
	type: () => string;
	unapply: (handler?: {
		handleHistoryEvent?: (eventType: string, command: unknown) => void;
	}) => void;
};
