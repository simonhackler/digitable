import type { ElkExtendedEdge, ElkNode, ElkPoint, ElkPort } from 'elkjs/lib/elk-api';
import {
	activation,
	caption,
	groupRoutes,
	participants,
	stageActors,
	stageList,
	transitionName,
	turnHandoff
} from '$lib/code-flow/flow';
import { findNode, owningNode, phaseTurn } from '$lib/code-flow/model';
import type { BuilderEdge, BuilderNode, BuilderProject } from '$lib/code-flow/types';

export const rowHeight = 54;
export const headerHeight = 86;

interface Card {
	node: BuilderNode;
	kind: 'phase' | 'stage' | 'current' | 'exit';
	moves: BuilderNode[];
	folded?: boolean;
	actor?: { label: string; group: boolean };
	entry?: boolean;
	entries?: BuilderEdge[];
}

interface Route {
	source: Card;
	target?: Card;
	edges: BuilderEdge[];
	kind: 'phase' | 'stage' | 'activation' | 'handoff';
	label: string;
	detail?: string;
}

function overview(project: BuilderProject, phases: BuilderNode[]) {
	const cards = phases.map((node): Card => ({
		node,
		kind: 'phase',
		moves: project.nodes.filter(
			(n) => n.kind === 'move' && owningNode(project, n.id, 'phase')?.id === node.id
		)
	}));
	const routes: Route[] = [];
	for (const source of cards) {
		const exits = project.edges.filter(
			(edge) =>
				edge.kind !== 'contains' &&
				edge.implementationEvent !== 'endTurn' &&
				findNode(project, edge.target)?.kind === 'phase' &&
				owningNode(project, edge.source, 'phase')?.id === source.node.id
		);
		for (const edges of groupRoutes(exits)) {
			const target = cards.find((card) => card.node.id === edges[0].target);
			if (!target) continue;
			routes.push({
				source,
				target,
				edges,
				kind: 'phase',
				label: caption(edges),
				detail: edges.length > 1 ? `${edges.length} transitions` : undefined
			});
		}
	}
	return { cards, routes };
}

// Each stage is a vertex; moves are separate output ports. Folding a stage
// reroutes its connections without changing the editable edges.
function inside(project: BuilderProject, phase: BuilderNode, collapsed: string[], count?: number) {
	const turn = phaseTurn(project, phase.id);
	const stages = stageList(project, phase);
	const actors = turn && stageActors(project, turn, stages, count);
	const edges = project.edges.filter(
		(edge) => edge.kind !== 'contains' && owningNode(project, edge.source, 'phase')?.id === phase.id
	);
	const entries = edges.filter(
		(edge) => edge.source === turn?.id && edge.kind === 'activePlayersTransition'
	);
	const handoff = turnHandoff(phase, turn, entries, count);
	const cards = stages.map((node): Card => ({
		node,
		kind: 'stage',
		moves: project.nodes.filter((n) => n.kind === 'move' && n.parentId === node.id),
		actor: actors?.get(node.id),
		folded: collapsed.includes(node.id),
		entry: handoff.entry === node.id,
		entries: entries.filter((edge) => edge.target === node.id)
	}));
	const direct = project.nodes.filter(
		(n) => n.kind === 'move' && (n.parentId === phase.id || n.parentId === turn?.id)
	);
	if (
		!cards.length ||
		direct.length ||
		handoff.entry === phase.id ||
		edges.some(
			(e) => e.source === phase.id || (e.target === phase.id && e.implementationEvent !== 'endTurn')
		)
	) {
		cards.unshift({
			node: phase,
			kind: 'current',
			moves: direct,
			entry: handoff.entry === phase.id && !!(direct.length || turn),
			actor: direct.length ? participants(turn?.turnParticipation, count) : undefined
		});
	}
	for (const edge of edges) {
		if (edge.implementationEvent === 'endTurn' || cards.some((c) => c.node.id === edge.target))
			continue;
		const node = findNode(project, edge.target);
		if (node?.kind === 'phase') cards.push({ node, kind: 'exit', moves: [] });
	}
	const routes: Route[] = [];
	for (const source of cards) {
		if (source.kind === 'exit') continue;
		const outgoing = edges.filter(
			(edge) =>
				edge.source === source.node.id ||
				source.moves.some((move) => move.id === edge.source) ||
				(source.kind === 'current' && edge.source === turn?.id)
		);
		for (const branch of groupRoutes(outgoing, true)) {
			const edge = branch[0];
			const condition = edge.condition || edge.label;
			if (edge.implementationEvent === 'endTurn') {
				routes.push({
					source,
					edges: branch,
					kind: 'handoff',
					label: condition || 'End turn',
					detail: condition ? 'End turn' : undefined
				});
				continue;
			}
			const target = cards.find((c) => c.node.id === edge.target);
			if (!target) continue;
			const kind =
				edge.kind === 'activePlayersTransition'
					? 'activation'
					: target.kind === 'stage'
						? 'stage'
						: 'phase';
			const detail = {
				activation:
					edge.source === turn?.id
						? 'Turn start'
						: `${participants(activation(edge), count).label} · Same turn`,
				stage: source === target ? 'Same player · Repeat' : 'Same player',
				phase: target.node.lifecycle?.terminal ? 'End game' : 'Change phase'
			}[kind];
			routes.push({
				source,
				target,
				edges: branch,
				kind,
				label: condition || detail,
				detail: condition ? detail : undefined
			});
		}
	}
	return { cards, routes };
}

// Conditions get their own space in the layered layout, separating parallel
// transitions and letting return paths form real cycles.
export function graphModel(
	project: BuilderProject,
	phases: BuilderNode[],
	phase: BuilderNode | undefined,
	collapsed: string[],
	count?: number
) {
	const { cards, routes } = phase
		? inside(project, phase, collapsed, count)
		: overview(project, phases);
	const children: ElkNode[] = [];
	const edges: ElkExtendedEdge[] = [];
	const outputs = new Map<string, string>();
	for (const [i, card] of cards.entries()) {
		const id = `n${i}`;
		const moves = card.kind === 'phase' || card.folded ? [] : card.moves;
		const width = card.kind === 'stage' ? 342 : 298;
		const height =
			card.kind === 'phase'
				? 116
				: card.kind === 'exit'
					? 82
					: headerHeight + moves.length * rowHeight + (moves.length ? 8 : 0);
		const ports: ElkPort[] = [];
		function port(name: string, side: string, x: number, y: number) {
			ports.push({
				id: name,
				width: 0,
				height: 0,
				x,
				y,
				layoutOptions: { 'elk.port.side': side }
			});
		}
		// Different incoming branches need their own arrowheads, particularly
		// when a same-player repeat and a new turn return to the same stage.
		const incoming = routes.filter((route) => route.target === card);
		const intervals = Math.max(1, incoming.length - 1);
		for (const [j, route] of incoming.entries()) {
			const name = `in${routes.indexOf(route)}`;
			const offset = j - (incoming.length - 1) / 2;
			if (phase) port(name, 'WEST', 0, 41 + offset * Math.min(17, 58 / intervals));
			else port(name, 'NORTH', width / 2 + offset * Math.min(24, (width - 48) / intervals), 0);
		}
		if (phase) port(`${id}out`, 'EAST', width, 40);
		else port(`${id}out`, 'SOUTH', width / 2, height);
		for (const [j, move] of moves.entries()) {
			const name = `${id}m${j}`;
			port(name, 'EAST', width, headerHeight + (j + 0.5) * rowHeight);
			outputs.set(move.id, name);
		}
		children.push({
			id,
			width,
			height,
			ports,
			layoutOptions: { 'elk.portConstraints': 'FIXED_POS' }
		});
		// Model order breaks cycles: a condition follows its source so that only
		// the return leg of a loop runs against the reading direction.
		for (const [index, route] of routes.entries()) {
			if (route.source !== card) continue;
			const key = `r${index}`;
			children.push({ id: key, width: phase ? 216 : 206, height: route.detail ? 62 : 42 });
			const sources = new Set(route.edges.map((edge) => outputs.get(edge.source) ?? `${id}out`));
			for (const [j, source] of [...sources].entries()) {
				edges.push({ id: `${key}:${j}`, sources: [source], targets: [key] });
			}
			if (route.target) edges.push({ id: `${key}:end`, sources: [key], targets: [`in${index}`] });
		}
	}
	const exits = routes.some((route) => !route.target);
	const graph: ElkNode = {
		id: 'graph',
		children,
		edges,
		layoutOptions: {
			'elk.algorithm': 'layered',
			'elk.direction': phase ? 'RIGHT' : 'DOWN',
			'elk.edgeRouting': 'ORTHOGONAL',
			'elk.spacing.nodeNode': '22',
			'elk.spacing.edgeNode': '22',
			'elk.layered.spacing.nodeNodeBetweenLayers': phase ? '52' : '30',
			'elk.layered.spacing.edgeNodeBetweenLayers': '22',
			'elk.layered.spacing.edgeEdgeBetweenLayers': '14',
			'elk.layered.cycleBreaking.strategy': 'MODEL_ORDER',
			'elk.separateConnectedComponents': String(!exits),
			'elk.padding': exits
				? '[top=12,left=12,bottom=32,right=24]'
				: '[top=12,left=12,bottom=12,right=12]'
		}
	};
	return { cards, routes, graph };
}

export function routeTitle(route: Route, project: BuilderProject) {
	return route.edges
		.map(
			(edge) =>
				`${findNode(project, edge.source)?.label} → ${route.target ? `${route.target.node.label} · ` : ''}${transitionName(edge)}${edge.condition ? `: ${edge.condition}` : ''}`
		)
		.join('\n');
}

// ELK lays out the transition as a leaf. Drop through the gap between columns
// if another card is below it, then skirt "After each move" to reach the hook.
export function turnExit(layout: ElkNode, vertex: ElkNode, target: { width: number; y: number }) {
	const center = layout.width! / 2;
	const x = vertex.x! + vertex.width! / 2;
	const y = vertex.y! + vertex.height!;
	const blocked = layout.children?.some((v) => v.y! >= y && v.x! <= x && x <= v.x! + v.width!);
	const lane = blocked ? vertex.x! + vertex.width! + 14 : x;
	const side = lane < center ? -1 : 1;
	const end = center + (side * target.width) / 2;
	const outer = center + side * Math.max(Math.abs(lane - center), target.width / 2 + 24);
	const bend = layout.height! - 12;
	const start = blocked
		? [
				{ x: vertex.x! + vertex.width!, y: y - vertex.height! / 2 },
				{ x: lane, y: y - vertex.height! / 2 }
			]
		: [{ x, y }];
	return wire([
		...start,
		...(outer === lane
			? []
			: [
					{ x: lane, y: bend },
					{ x: outer, y: bend }
				]),
		{ x: outer, y: target.y },
		{ x: end, y: target.y }
	]);
}

export function wire(points: ElkPoint[]) {
	const towards = (a: ElkPoint, b: ElkPoint) => {
		const distance = Math.hypot(b.x - a.x, b.y - a.y);
		const scale = distance ? Math.min(0.5, 10 / distance) : 0;
		return `${a.x + (b.x - a.x) * scale},${a.y + (b.y - a.y) * scale}`;
	};
	return points
		.map((p, i) => {
			if (!i) return `M${p.x},${p.y}`;
			if (i === points.length - 1) return `L${p.x},${p.y}`;
			return `L${towards(p, points[i - 1])} Q${p.x},${p.y} ${towards(p, points[i + 1])}`;
		})
		.join(' ');
}
