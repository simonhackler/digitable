import ts from 'typescript';
import type { BuilderEdge, BuilderNode, BuilderProject, BuilderTurnParticipation } from './types';
import { sourceFacts } from './facts';
import { applyChange, defaultPhaseName, materializePhase, type Anchor, type Change } from './edits';
import { Syntax, field, keyOf, memberOf, valueOf } from './syntax';
import { hookLabel, turnFields, type TurnFields } from './turns';
import { readRules, ruleCaption, type Rules } from './rules';
import { readInputs, type Choice } from './inputs';

export { defaultPhaseName, type Change };

export interface ElementInfo extends TurnFields {
	key: string;
	start: number;
	end: number;
	editable: boolean;
	label?: string;
	description?: string;
	rules: Rules;
	choices?: Choice[];
	participation?: BuilderTurnParticipation;
	customParticipation?: boolean;
	customDestination?: boolean;
	minPlayers?: number;
	maxPlayers?: number;
	activePlayers?: string;
	sourceId?: string;
	/** Ordered array entries; a single activation can produce several graph edges. */
	transitionIds?: string[];
	priority?: number;
	event?: string;
	target?: string;
	when?: string;
	inputs?: string;
	enumerate?: string;
	move?: string;
	players?: string;
}

export interface Analysis {
	project: BuilderProject;
	issues: string[];
	elements: Record<string, ElementInfo>;
}

function info(key: string, node: ts.Node, editable = true): ElementInfo {
	return { key, start: node.getStart(), end: node.end, editable, rules: {} };
}

function idFor(parent: string, kind: string, key: string) {
	return `${parent}/${kind}:${key.replaceAll('%', '%25').replaceAll('/', '%2F')}`;
}

function activations(syntax: Syntax, value: ts.Node | undefined, path: string) {
	const players = syntax.object(value, path);
	const groups: BuilderTurnParticipation[] = [];
	function add(scope: BuilderTurnParticipation['scope'], raw?: ts.Node, seat?: string) {
		const resolved = syntax.resolve(raw);
		const config =
			resolved && ts.isObjectLiteralExpression(resolved) ? syntax.object(raw, path) : undefined;
		const stage = syntax.string(config ? field(config, 'stage') : raw);
		if (!stage && resolved?.kind !== ts.SyntaxKind.NullKeyword) {
			syntax.issues.push(`${path}: custom stage assignment.`);
			return;
		}
		const group: BuilderTurnParticipation = {
			scope,
			stage,
			mode: scope === 'currentPlayer' ? 'sequential' : 'parallelWindow'
		};
		for (const limit of ['minMoves', 'maxMoves'] as const) {
			const n = syntax.resolve(field(config, limit) ?? field(players, limit));
			if (n && ts.isNumericLiteral(n)) group[limit] = Number(n.text);
		}
		if (seat !== undefined) {
			const existing = groups.find(
				(g) =>
					g.scope === scope &&
					g.stage === stage &&
					g.minMoves === group.minMoves &&
					g.maxMoves === group.maxMoves
			);
			if (existing) {
				existing.players!.push(seat);
				return;
			}
			group.players = [seat];
		}
		groups.push(group);
	}
	for (const member of players?.properties ?? []) {
		const key = keyOf(member)!;
		if (key === 'currentPlayer' || key === 'others' || key === 'all') add(key, valueOf(member));
		else if (key === 'value') {
			const seats = syntax.object(valueOf(member), `${path}.value`);
			for (const seat of seats?.properties ?? [])
				add('specificPlayers', valueOf(seat), keyOf(seat));
		} else if (key !== 'minMoves' && key !== 'maxMoves')
			syntax.issues.push(`${path}.${key}: custom activation.`);
	}
	return groups;
}

// Keep AST references local to a single parse. Only the plain graph and source
// ranges cross the UI boundary; an edit always resolves its ID against fresh text.
function projectSource(syntax: Syntax) {
	const { issues } = syntax;
	const project: BuilderProject = {
		schemaVersion: 1,
		name: 'Game',
		description: '',
		nodes: [],
		edges: []
	};
	const elements: Record<string, ElementInfo> = {};
	const anchors = new Map<string, Anchor>();
	const result = { analysis: { project, issues, elements }, anchors };
	if (issues.length) return result;
	const game = syntax.game();
	if (!game) return result;

	function addNode(
		kind: BuilderNode['kind'],
		key: string,
		entry: ts.Node,
		parent?: BuilderNode,
		implicit = false
	) {
		// Keep the inspector and all child selections stable on first phase edit.
		const identity = kind === 'phase' && implicit ? defaultPhaseName : key;
		const id = parent ? idFor(parent.id, kind, identity) : 'game';
		const raw = valueOf(entry)!;
		const value = syntax.resolve(raw);
		const short =
			kind === 'move' &&
			value &&
			(ts.isFunctionDeclaration(value) ||
				ts.isFunctionExpression(value) ||
				ts.isArrowFunction(value) ||
				ts.isMethodDeclaration(value));
		const obj = kind === 'game' ? game : short || implicit ? undefined : syntax.object(raw, id);
		const meta = syntax.object(field(obj, 'metadata'), `${id}.metadata`);
		const text = (name: string) => {
			const member = field(meta, name);
			const text = syntax.string(member);
			if (member && text === undefined) issues.push(`${id}.metadata.${name}: custom code.`);
			return text;
		};
		const label = text('label');
		const description = text('description');
		const node: BuilderNode = {
			id,
			kind,
			label: label || (kind === 'turn' ? 'Player turn' : identity),
			description: description ?? '',
			actor: text('actor'),
			requirements: text('requirements'),
			effects: text('effects'),
			parentId: parent?.id,
			position: { x: 0, y: 0 }
		};
		if (kind === 'phase') {
			const start = syntax.resolve(field(obj, 'start'));
			node.start = implicit || start?.kind === ts.SyntaxKind.TrueKeyword;
			if (start && !node.start && start.kind !== ts.SyntaxKind.FalseKeyword)
				issues.push(`${id}.start: custom code.`);
		}
		const location = obj ?? (short ? value! : entry);
		const item = info(key, location, !!(obj || short || implicit));
		item.label = label;
		item.description = description;
		item.rules = readRules(syntax, kind, obj, meta, id, short ? value : undefined);
		if (kind === 'game') {
			for (const key of ['minPlayers', 'maxPlayers'] as const) {
				const value = syntax.resolve(field(obj, key));
				if (value && ts.isNumericLiteral(value)) item[key] = Number(value.text);
			}
		}
		if (kind === 'turn') {
			if (!obj && !implicit) item.dynamicTurn = true;
			else Object.assign(item, turnFields(syntax, obj, node));
			// A built-in rotation does not implement a separate custom order request.
			if (item.preset && item.rules.order)
				item.rules.order.status = item.rules.order.text ? 'missing' : 'empty';
		}
		if (kind === 'phase' || kind === 'stage') {
			const next = field(obj, 'next');
			item.next = next?.getText();
			item.customDestination = !!next && syntax.string(next) === undefined;
		}
		if (kind === 'game' || kind === 'phase' || kind === 'turn') {
			for (const hook of ['setup', 'onBegin', 'onMove', 'endIf', 'onEnd', 'playerView'] as const) {
				const value = field(obj, hook);
				const rule = item.rules[hook];
				if (value || rule?.text)
					(node.lifecycle ??= {})[hook] = ruleCaption(
						rule,
						hookLabel(value?.getText() ?? '', hook)
					);
			}
		}
		if (kind === 'move') {
			item.transitionIds = [];
			item.move = short ? raw.getText() : field(obj, 'move')?.getText();
			item.inputs = field(obj, 'inputs')?.getText();
			item.choices = readInputs(syntax, field(obj, 'inputs'));
			item.enumerate = field(obj, 'enumerate')?.getText();
			node.enumerate = !!item.enumerate;
			if (obj && !item.move) issues.push(`${id}: missing move implementation.`);
		}
		for (const hook of ['move', 'onBegin', 'onEnd', 'onMove', 'endIf']) {
			const fn = short && hook === 'move' ? value : syntax.resolve(field(obj, hook));
			if (!fn) continue;
			const events = sourceFacts(fn).events;
			if (events.length)
				issues.push(`${id}.${hook}: custom code calls ${events.join(', ')}; no inferred routes.`);
		}
		elements[id] = item;
		anchors.set(id, {
			kind,
			entry,
			obj: implicit && ts.isObjectLiteralExpression(entry) ? entry : obj,
			implicit
		});
		project.nodes.push(node);
		if (parent)
			project.edges.push({ id: `contains:${id}`, kind: 'contains', source: parent.id, target: id });
		return node;
	}

	function edge(edge: BuilderEdge, item: ElementInfo, anchor: Anchor) {
		project.edges.push(edge);
		elements[edge.id] = item;
		anchors.set(edge.id, anchor);
	}

	function next(node: BuilderNode, siblings: Map<string, BuilderNode>) {
		const obj = anchors.get(node.id)?.obj;
		const entry = memberOf(obj, 'next');
		if (!entry) return;
		const key = syntax.string(valueOf(entry));
		const target = key && siblings.get(key);
		if (!target) {
			issues.push(`${node.label}.next: ${key ? `unknown destination "${key}"` : 'custom code'}.`);
			return;
		}
		const phase = node.kind === 'phase';
		edge(
			{
				id: `${node.id}/next`,
				kind: phase ? 'phaseTransition' : 'stageTransition',
				condition: phase ? node.lifecycle?.endIf : undefined,
				source: node.id,
				target: target.id,
				implementationEvent: phase ? 'endPhase' : 'endStage'
			},
			{ ...info('next', entry), target: key, event: 'next' },
			{ kind: 'next', entry, obj }
		);
		return target;
	}

	const root = addNode('game', syntax.string(field(game, 'name')) || 'Game', game);
	project.name = root.label;
	project.description = root.description;
	const phases = new Map<string, BuilderNode>();
	const configs = syntax.object(field(game, 'phases'), 'phases');
	if (field(game, 'phases') && !configs) return result;
	const implicit = !configs?.properties.length;
	if (implicit) phases.set('', addNode('phase', '', game, root, true));
	else {
		for (const member of configs.properties) {
			const key = keyOf(member)!;
			phases.set(key, addNode('phase', key, member, root));
		}
		if (field(game, 'moves'))
			issues.push('Global moves alongside named phases: only phase-local moves are shown.');
	}
	for (const phase of phases.values()) {
		const obj = anchors.get(phase.id)?.obj;
		if (!obj) continue;
		const nextPhase = implicit ? undefined : next(phase, phases);
		const localTurn = memberOf(obj, 'turn');
		const turnEntry = localTurn ?? memberOf(game, 'turn');
		// Even a phase without a turn property uses engine defaults. Materialize
		// that property only on the first edit, keeping the same selection ID.
		const turn = addNode('turn', 'turn', turnEntry ?? obj, phase, !turnEntry);
		const turnObj = turnEntry ? anchors.get(turn.id)?.obj : undefined;
		if (!localTurn && turnEntry) {
			elements[turn.id].editable = false;
			issues.push(`${phase.label}: inherited game turn. Edit the shared definition in source.`);
		}
		const stages = new Map<string, BuilderNode>();
		const stageMap = syntax.object(field(turnObj, 'stages'), `${phase.label}.turn.stages`);
		for (const member of stageMap?.properties ?? []) {
			const key = keyOf(member)!;
			stages.set(key, addNode('stage', key, member, turn));
		}

		function activate(
			source: BuilderNode,
			id: string,
			raw: ts.Node | undefined,
			item: ElementInfo,
			anchor: Anchor,
			label?: string
		) {
			const before = issues.length;
			const groups = activations(syntax, raw, id);
			const owner = source === turn ? elements[turn.id] : item;
			const single = groups.length === 1 && groups[0];
			const value =
				raw && ts.isObjectLiteralExpression(raw) && raw.properties.length === 1
					? valueOf(raw.properties[0])
					: undefined;
			const literal = (v?: ts.Node) =>
				v && (ts.isStringLiteralLike(v) || v.kind === ts.SyntaxKind.NullKeyword);
			if (
				single &&
				issues.length === before &&
				value &&
				(single.scope === 'specificPlayers'
					? ts.isObjectLiteralExpression(value) &&
						value.properties.every((p) => literal(valueOf(p)))
					: literal(value))
			)
				owner.participation = single;
			else owner.customParticipation = true;
			groups.forEach((group, i) => {
				const stage = group.stage && stages.get(group.stage);
				if (stage) group.stageId = stage.id;
				if (source === turn && groups.length === 1 && (stage || !group.stage))
					source.turnParticipation = group;
				if (!stage) {
					if (group.stage)
						issues.push(`${id}: no matching stage for ${group.stage ?? 'activation'}.`);
					return;
				}
				edge(
					{
						id: i ? `${id}/${i}` : id,
						source: source.id,
						target: stage.id,
						kind: 'activePlayersTransition',
						implementationEvent: 'setActivePlayers',
						activePlayersScope: group.scope,
						turnParticipation: group,
						label,
						condition:
							label || (item.when ? ruleCaption(item.rules.when, 'Conditional') : undefined)
					},
					{ ...item, target: group.stage },
					anchor
				);
			});
			if (!groups.length && source !== turn) issues.push(`${id}: no static player activation.`);
		}

		const active = memberOf(turnObj, 'activePlayers');
		if (active) {
			const players = valueOf(active)!;
			elements[phase.id].activePlayers = elements[turn.id].activePlayers = players.getText();
			activate(
				turn,
				`${turn.id}/activePlayers`,
				players,
				{
					...info('activePlayers', active),
					event: 'setActivePlayers',
					players: players.getText()
				},
				{ kind: 'activePlayers', obj: turnObj, entry: active }
			);
		}

		for (const parent of [phase, ...stages.values()]) {
			const nextStage = parent.kind === 'stage' ? next(parent, stages) : undefined;
			const moves = syntax.object(
				field(anchors.get(parent.id)?.obj, 'moves'),
				`${parent.label}.moves`
			);
			for (const member of moves?.properties ?? []) {
				const move = addNode('move', keyOf(member)!, member, parent);
				const config = anchors.get(move.id)?.obj;
				const list = syntax.array(field(config, 'transitions'), `${move.label}.transitions`);
				list?.elements.forEach((entry, index) => {
					const id = `${move.id}/transition:${index}`;
					elements[move.id].transitionIds!.push(id);
					const obj = syntax.object(entry, id);
					if (!obj) return;
					const event = syntax.string(field(obj, 'event'));
					const target = syntax.string(field(obj, 'target'));
					const label = syntax.string(field(obj, 'label'));
					const item: ElementInfo = {
						...info('transition', entry),
						rules: readRules(
							syntax,
							'transition',
							obj,
							syntax.object(field(obj, 'metadata'), `${id}.metadata`),
							id
						),
						sourceId: move.id,
						priority: index,
						label,
						description: syntax.string(field(obj, 'description')),
						event,
						target,
						when: field(obj, 'when')?.getText(),
						players: field(obj, 'players')?.getText()
					};
					const anchor: Anchor = { kind: 'transition', obj, entry, phases, stages, phase };
					anchors.set(id, anchor);
					elements[id] = item;
					if (event === 'setActivePlayers') {
						activate(move, id, field(obj, 'players'), item, anchor, label);
						return;
					}
					let dest: BuilderNode | undefined;
					switch (event) {
						case 'setPhase':
							dest = target ? phases.get(target) : undefined;
							break;
						case 'setStage':
							dest = target ? stages.get(target) : undefined;
							break;
						case 'endTurn':
							dest = phase;
							break;
						case 'endPhase':
							dest = nextPhase;
							break;
						case 'endStage':
							dest = nextStage;
							break;
						default:
							issues.push(`${id}: unsupported or dynamic event.`);
							return;
					}
					if (!dest) {
						if (event === 'setPhase' || event === 'setStage')
							issues.push(
								`${id}: ${event} has no static destination${target ? ` "${target}"` : ''}.`
							);
						return;
					}
					edge(
						{
							id,
							source: move.id,
							target: dest.id,
							label,
							condition:
								label || (item.when ? ruleCaption(item.rules.when, 'Conditional') : undefined),
							kind:
								event === 'endStage' || event === 'setStage'
									? 'moveStageTransition'
									: 'movePhaseTransition',
							implementationEvent: event
						},
						item,
						anchor
					);
				});
			}
		}
	}
	for (const phase of phases.values()) {
		const anchor = anchors.get(phase.id)!;
		anchor.phase = phase;
		anchor.phases = phases;
	}
	for (const [id, { entry, obj }] of anchors) {
		if (!syntax.editable(entry) || !syntax.editable(obj)) elements[id].editable = false;
	}
	return result;
}

export function analyze(source: string): Analysis {
	const syntax = new Syntax(source);
	const { analysis } = projectSource(syntax);
	if (syntax.bare)
		for (const item of Object.values(analysis.elements)) {
			item.start--;
			item.end--;
		}
	return analysis;
}

export function editSource(source: string, id: string, change: Change): string {
	const syntax = new Syntax(source);
	const { analysis, anchors } = projectSource(syntax);
	const anchor = anchors.get(id);
	if (!anchor || !analysis.elements[id].editable)
		throw new Error('Element not found or read-only. Check the source and analysis issues.');
	const item = analysis.elements[id];
	const editingDefault =
		anchor.kind === 'phase' && anchor.implicit && ('rule' in change || 'field' in change);
	const addingSibling =
		anchor.kind === 'game' &&
		'add' in change &&
		change.add === 'phase' &&
		analysis.project.nodes.some((n) => n.kind === 'phase' && anchors.get(n.id)?.implicit) &&
		(field(anchor.obj, 'turn') || field(anchor.obj, 'moves'));
	if (editingDefault || addingSibling) {
		const promoted = materializePhase(syntax, anchors.get('game')!.obj!);
		return editSource(promoted, id, change);
	}
	if ('preset' in change && !item.preset)
		throw new Error('Describe the custom turn order instead.');
	if ('input' in change && !item.choices)
		throw new Error('These choices are managed by the implementation.');
	if ('participation' in change && item.customParticipation)
		throw new Error('This participation rule is managed by the implementation.');
	if ('field' in change && change.field === 'next' && item.customDestination)
		throw new Error('Describe the destination rule instead.');
	let result = applyChange(syntax, anchor, change, anchors, item.rules);
	if ('input' in change && result !== source) {
		for (const rule of ['move', 'enumerate'] as const) {
			const spec = item.rules[rule];
			if (spec?.status === 'implemented')
				result = editSource(result, id, { rule, text: spec.text, review: true });
		}
	}
	return result;
}
