export { default as SvgCanvasHost } from './svelte/SvgCanvasHost.svelte';
export { createEditorController } from './svelte/createEditorController.svelte.ts';
export { createSvgCanvas } from './core/createSvgCanvas';
export type { CreateSvgCanvasArgs, SvgCanvasConstructor } from './core/createSvgCanvas';
export {
	isSvgClaimDomain,
	isSvgInteractionKind,
	svgInteractionClaimDomains,
	svgInteractionClaims
} from './core/types';
export type * from './core/types';
export { default as ReferenceEditor } from './reference/ReferenceEditor.svelte';
export { default as ReferenceEditorToolbar } from './reference/Toolbar.svelte';
export {
	SVG_DOCUMENT_SCHEMA_VERSION,
	isNodeId,
	isSvgDocument,
	validateSvgDocument
} from './crdt/model';
export type * from './crdt/model';
export { compare, comparePosition, isPositionId, positionBetween } from './crdt/position';
export type { PositionId } from './crdt/position';
export {
	SVG_NODE_ID_ATTRIBUTE,
	SVG_PATH_COMMANDS_ATTRIBUTE,
	SVG_POINTS_ATTRIBUTE,
	SVG_INCREMENTAL_ATTRIBUTES,
	parseSvgAttributeChanges,
	parseSvg,
	parseSvgDocument,
	serializeSvg,
	serializeSvgDocument
} from './crdt/codec';
export type { ParseSvgOptions, SerializeSvgOptions, SvgAttributeChange } from './crdt/codec';
export { applySvgDocument, applySvgNodes } from './crdt/apply';
export { readSvgDocument, storeSvgDocument, isStoredSvgDocument } from './crdt/storage';
export type { StoredSvgDocument, StoredSvgNode } from './crdt/storage';
export { createSvgDocumentBinding } from './crdt/binding.svelte';
export type { SvgDocumentBinding } from './crdt/binding.svelte';
