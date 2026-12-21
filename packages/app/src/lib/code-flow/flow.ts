import { owningNode, phaseTurn } from '$lib/code-flow/model';
import type {
	BuilderEdge,
	BuilderNode,
	BuilderProject,
	BuilderTurnParticipation
} from '$lib/code-flow/types';

export function stageList(project: BuilderProject, phase: BuilderNode) {
	const turn = phaseTurn(project, phase.id);
	if (!turn) return [];
	return project.nodes.filter((node) => node.kind === 'stage' && node.parentId === turn.id);
}

export function participants(value?: BuilderTurnParticipation, count?: number) {
	switch (value?.scope) {
		case 'all':
			return {
				label: value.mode === 'simultaneous' ? 'All players · independently' : 'All players active',
				group: true
			};
		case 'others':
			return { label: count === 2 ? 'Other player' : 'Other players', group: count !== 2 };
		case 'specificPlayers': {
			const seats = value.players ?? [];
			if (!seats.length) return { label: 'Selected players', group: true };
			if (seats.length === 1) return { label: `Seat ${seats[0]}`, group: false };
			return { label: `Seats ${seats.join(' + ')}`, group: true };
		}
		default:
			return { label: 'Turn owner', group: false };
	}
}

export function activation(edge: BuilderEdge): BuilderTurnParticipation {
	return (
		edge.turnParticipation ?? {
			scope: edge.activePlayersScope ?? 'currentPlayer',
			mode: 'parallelWindow'
		}
	);
}

// An activation replaces the eligible seats. A stage transition carries the
// same actor forward, including through branches and cycles.
export function stageActors(
	project: BuilderProject,
	turn: BuilderNode,
	stages: BuilderNode[],
	count?: number
) {
	const actors = new Map(stages.map((stage) => [stage.id, new Set<BuilderTurnParticipation>()]));
	const paths = new Map<string, string[]>();
	const pending: [string, BuilderTurnParticipation][] = [];
	const initial = turn.turnParticipation;
	if (
		initial?.stageId &&
		!project.edges.some(
			(edge) => edge.source === turn.id && edge.kind === 'activePlayersTransition'
		)
	) {
		pending.push([initial.stageId, initial]);
	}
	for (const edge of project.edges) {
		if (!actors.has(edge.target)) continue;
		if (edge.kind === 'activePlayersTransition') {
			pending.push([edge.target, activation(edge)]);
			continue;
		}
		if (edge.kind !== 'stageTransition' && edge.kind !== 'moveStageTransition') continue;
		const source = owningNode(project, edge.source, 'stage');
		if (source) {
			paths.set(source.id, [...(paths.get(source.id) ?? []), edge.target]);
			continue;
		}
		pending.push([
			edge.target,
			turn.turnParticipation ?? { mode: 'sequential', scope: 'currentPlayer' }
		]);
	}
	for (const [id, value] of pending) {
		const choices = actors.get(id);
		if (!choices || choices.has(value)) continue;
		choices.add(value);
		if (value.next?.stageId) pending.push([value.next.stageId, value.next]);
		for (const next of paths.get(id) ?? []) pending.push([next, value]);
	}
	return new Map(
		stages.map((stage) => {
			const choices = [...(actors.get(stage.id) ?? [])];
			const options = choices.map((value) => participants(value, count));
			const owner = choices.length && choices.every((value) => value.scope === 'currentPlayer');
			const role = stage.actor?.trim() || (owner ? turn.actor?.trim() : undefined);
			const labels = new Set(options.map((option) => option.label));
			const label = [role, [...labels].join(' or ')].filter(Boolean).join(' · ');
			return [stage.id, { label: label || 'No activation', group: options.some((o) => o.group) }];
		})
	);
}

// endTurn returns to the initial activation in this phase, not its next phase.
export function turnHandoff(
	phase: BuilderNode,
	turn: BuilderNode | undefined,
	entries: BuilderEdge[],
	count?: number
) {
	if (entries.length > 1 || entries[0]?.condition?.trim()) {
		return { actor: 'Conditional start', entry: phase.id };
	}
	const participation = entries.length ? activation(entries[0]) : turn?.turnParticipation;
	const entry = entries[0]?.target ?? participation?.stageId ?? phase.id;
	const role = turn?.actor?.trim().toLowerCase() || 'player';
	const actor =
		!participation || participation.scope === 'currentPlayer'
			? `Next ${role}${turn?.turnOrder?.kind === 'once' ? ' if any' : ''}`
			: participation.scope === 'all'
				? 'All players'
				: participants(participation, count).label;
	return { actor, entry };
}

export function transitionName(edge: BuilderEdge) {
	switch (edge.implementationEvent) {
		case 'endTurn':
			return 'End turn';
		case 'endPhase':
			return 'End phase';
		case 'endStage':
			return 'End stage';
		case 'setPhase':
			return 'Change phase';
		case 'setStage':
			return 'Change stage';
		case 'setActivePlayers':
			return 'Activate players';
		default:
			return edge.kind === 'phaseTransition' ? 'Next phase' : 'Transition';
	}
}

export function caption(edges: BuilderEdge[]) {
	const labels = new Set(edges.map((edge) => edge.condition || edge.label || transitionName(edge)));
	const text = [...labels].join(' or ');
	return labels.size > 1 && text.length > 54 ? `${labels.size} conditions` : text;
}

// The overview can summarize parallel transitions, but inside the turn each
// distinct predicate must stay independently selectable.
export function groupRoutes(edges: BuilderEdge[], separateConditions = false) {
	const groups = new Map<string, BuilderEdge[]>();
	for (const edge of edges) {
		const key = JSON.stringify([
			edge.target,
			edge.kind,
			edge.activePlayersScope,
			edge.turnParticipation,
			edge.implementationEvent,
			separateConditions ? edge.condition || edge.label : undefined
		]);
		const group = groups.get(key);
		if (group) group.push(edge);
		else groups.set(key, [edge]);
	}
	return groups.values();
}
