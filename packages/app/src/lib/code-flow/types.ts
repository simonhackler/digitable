/** The part of the builder graph projected from the game source. */
export interface BuilderProject {
	schemaVersion: 1;
	name: string;
	description: string;
	nodes: BuilderNode[];
	edges: BuilderEdge[];
}

export type BuilderNodeKind = 'game' | 'phase' | 'turn' | 'stage' | 'move';
export type BuilderEdgeKind =
	| 'contains'
	| 'phaseTransition'
	| 'stageTransition'
	| 'activePlayersTransition'
	| 'movePhaseTransition'
	| 'moveStageTransition';

export type BuilderImplementationEvent =
	| 'setPhase'
	| 'endPhase'
	| 'endTurn'
	| 'setStage'
	| 'endStage'
	| 'setActivePlayers';

export type BuilderTurnOrderKind =
	| 'default'
	| 'reset'
	| 'continue'
	| 'once'
	| 'custom'
	| 'customFrom'
	| 'customFunction';

export interface BuilderTurnOrder {
	kind: BuilderTurnOrderKind;
	first?: string;
	next?: string;
}

export type BuilderActivePlayersScope = 'currentPlayer' | 'others' | 'all' | 'specificPlayers';

export interface BuilderTurnParticipation {
	mode: 'sequential' | 'simultaneous' | 'parallelWindow';
	scope: BuilderActivePlayersScope;
	players?: string[];
	stage?: string;
	stageId?: string;
	minMoves?: number;
	maxMoves?: number;
	next?: BuilderTurnParticipation;
}

export type Lifecycle =
	| 'setup'
	| 'onBegin'
	| 'onEnd'
	| 'onMove'
	| 'endIf'
	| 'terminal'
	| 'playerView';

export interface BuilderNode {
	id: string;
	kind: BuilderNodeKind;
	label: string;
	description: string;
	position: { x: number; y: number };
	parentId?: string;
	start?: boolean;
	actor?: string;
	requirements?: string;
	effects?: string;
	minMoves?: number;
	maxMoves?: number;
	turnParticipation?: BuilderTurnParticipation;
	turnOrder?: BuilderTurnOrder;
	lifecycle?: Partial<Record<Lifecycle, string>>;
	enumerate?: boolean;
}

export interface BuilderEdge {
	id: string;
	kind: BuilderEdgeKind;
	source: string;
	target: string;
	implementationEvent?: BuilderImplementationEvent;
	activePlayersScope?: BuilderActivePlayersScope;
	turnParticipation?: BuilderTurnParticipation;
	label?: string;
	condition?: string;
}
