import ts from 'typescript';
import type { BuilderActivePlayersScope, BuilderNode } from './types';
import { presetOrder, type Preset } from './turns';
import { placeholder, type RuleKey, type Rules } from './rules';
import { inputValue, type Choice } from './inputs';
import { parseSource } from './facts';
import {
	diagnostics,
	field,
	keyOf,
	memberOf,
	valueOf,
	type List,
	type Obj,
	type Syntax
} from './syntax';

export type Change =
	| {
			field:
				| 'label'
				| 'description'
				| 'actor'
				| 'effects'
				| 'requirements'
				| 'event'
				| 'target'
				| 'next'
				| 'minMoves'
				| 'maxMoves'
				| 'minPlayers'
				| 'maxPlayers';
			value: string;
	  }
	| { rule: RuleKey; text: string; review?: boolean }
	| { input: Choice; removeInput?: boolean }
	| {
			participation: BuilderActivePlayersScope;
			stage: string | null;
			seats?: string[];
	  }
	| { add: 'phase' | 'stage' | 'move' | 'transition'; key: string }
	| { start: true }
	| { preset: Preset }
	| { remove: true }
	| { shift: 1 | -1 };

export interface Anchor {
	kind: BuilderNode['kind'] | 'next' | 'transition' | 'activePlayers';
	entry: ts.Node;
	obj?: Obj;
	implicit?: boolean;
	phases?: Map<string, BuilderNode>;
	stages?: Map<string, BuilderNode>;
	phase?: BuilderNode;
}

interface Patch {
	start: number;
	end: number;
	text: string;
}

export const defaultPhaseName = 'Default phase';

function replace(node: ts.Node, text: string): Patch {
	return { start: node.getStart(), end: node.end, text };
}

function remove(node: ts.Node): Patch[] {
	const patches = [replace(node, '')];
	// Delete just the following comma, if any. Even comments between an
	// initializer and the comma belong to the surrounding source.
	const scanner = ts.createScanner(
		ts.ScriptTarget.Latest,
		true,
		ts.LanguageVariant.Standard,
		node.getSourceFile().text
	);
	scanner.setTextPos(node.end);
	if (scanner.scan() === ts.SyntaxKind.CommaToken)
		patches.push({ start: scanner.getTokenPos(), end: scanner.getTextPos(), text: '' });
	return patches;
}

function append(list: List, text: string): Patch[] {
	const items = ts.isObjectLiteralExpression(list) ? list.properties : list.elements;
	const source = list.getSourceFile().text;
	const end = list.end - 1;
	const multiline = source.slice(items.end, end).includes('\n');
	const patches: Patch[] = [];
	if (items.length && !items.hasTrailingComma)
		patches.push({ start: items.end, end: items.end, text: ',' });
	if (multiline) {
		const start = source.lastIndexOf('\n', end) + 1;
		const indent = source.slice(start, end);
		const first = items[0]?.getStart();
		const before =
			first === undefined ? '' : source.slice(source.lastIndexOf('\n', first) + 1, first);
		if (!indent.trim()) {
			const spaces = before && !before.trim() ? before : `${indent}\t`;
			const newline = source[start - 2] === '\r' ? '\r\n' : '\n';
			return [
				...patches,
				{ start, end: start, text: spaces + text + (items.hasTrailingComma ? ',' : '') + newline }
			];
		}
	}
	const space = items.length && end === items.end ? ' ' : '';
	patches.push({ start: end, end, text: space + text + (items.hasTrailingComma ? ',' : '') });
	return patches;
}

function name(key: string) {
	if (!key.trim() || key === '__proto__') throw new Error('Choose another name.');
	return /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
}

function object(syntax: Syntax, node: ts.Node) {
	const obj = syntax.resolve(node);
	if (!obj || !ts.isObjectLiteralExpression(obj) || !syntax.editable(obj))
		throw new Error('Cannot edit a shared or dynamic object.');
	return obj;
}

// Values are serialized literals or fixed templates, never designer expressions.
function set(syntax: Syntax, obj: Obj, path: string[], value: string, adding = false): Patch[] {
	const [key, ...rest] = path;
	const member = memberOf(obj, key);
	if (rest.length) {
		if (member) return set(syntax, object(syntax, valueOf(member)!), rest, value, adding);
		if (!value) return [];
		const last = rest.pop()!;
		const nested = rest.reduceRight(
			(v, k) => `{ ${name(k)}: ${v} }`,
			`{ ${name(last)}: ${value} }`
		);
		return append(obj, `${name(key)}: ${nested}`);
	}
	if (adding && member) throw new Error(`${key} already exists.`);
	if (!value) return member ? remove(member) : [];
	const text = `${name(key)}: ${value}`;
	if (!member) return append(obj, text);
	return [
		ts.isPropertyAssignment(member) ? replace(member.initializer, value) : replace(member, text)
	];
}

function eventChange(syntax: Syntax, anchor: Anchor, event: string) {
	const obj = anchor.obj!;
	if (
		!['setPhase', 'setStage', 'endPhase', 'endStage', 'endTurn', 'setActivePlayers'].includes(event)
	)
		throw new Error('Unsupported transition event.');
	const patches: Patch[] = [];
	const additions: string[] = [];
	function write(key: string, value: string) {
		if (memberOf(obj, key)) patches.push(...set(syntax, obj, [key], value));
		else additions.push(`${key}: ${value}`);
	}
	write('event', JSON.stringify(event));
	const target = syntax.string(field(obj, 'target'));
	const playerEvent = event === 'setActivePlayers';
	const destinations =
		event === 'setPhase' ? anchor.phases : event === 'setStage' ? anchor.stages : undefined;
	let replacement: string | undefined;
	if (destinations && (!target || !destinations.has(target))) {
		const keys = [...destinations.keys()].filter(Boolean);
		const key = keys.find((k) => destinations.get(k) !== anchor.phase) ?? keys[0];
		if (!key) throw new Error(`Add a ${event === 'setPhase' ? 'phase' : 'stage'} first.`);
		replacement = JSON.stringify(key);
	}
	if (playerEvent && !memberOf(obj, 'players')) {
		const stage =
			target && anchor.stages?.has(target) ? target : anchor.stages?.keys().next().value;
		replacement = `{ currentPlayer: ${JSON.stringify(stage ?? null)} }`;
	}
	const obsolete = !playerEvent ? memberOf(obj, 'players') : memberOf(obj, 'target');
	const key = playerEvent ? 'players' : 'target';
	if (obsolete && replacement && !memberOf(obj, key))
		patches.push(replace(obsolete, `${key}: ${replacement}`));
	else {
		if (obsolete) patches.push(...remove(obsolete));
		if (replacement) write(key, replacement);
	}
	if (!playerEvent && !destinations) patches.push(...set(syntax, obj, ['target'], ''));
	if (additions.length) patches.push(...append(obj, additions.join(', ')));
	return patches;
}

function transition(key: string) {
	return key ? `{ event: 'setPhase', target: ${JSON.stringify(key)} }` : `{ event: 'endTurn' }`;
}
const metadataFields = ['label', 'description', 'requirements', 'effects', 'actor'];

// Promote short-form moves at their use site. Local functions and constants
// stay intact, even when the same function backs more than one move.
function shortMove(member: ts.ObjectLiteralElementLike, change: Change, spec?: string): Patch[] {
	const key = keyOf(member)!;
	let extra: string;
	if ('add' in change && change.add === 'transition')
		extra = `transitions: [${transition(change.key)}]`;
	else if ('rule' in change && spec) extra = `metadata: { rules: { ${change.rule}: ${spec} } }`;
	else if ('input' in change && !change.removeInput)
		extra = `inputs: { ${name(change.input.key)}: ${inputValue(change.input)} }`;
	else if ('field' in change && metadataFields.includes(change.field)) {
		if (!change.value.trim()) return [];
		extra = `metadata: { ${change.field}: ${JSON.stringify(change.value)} }`;
	} else throw new Error('Unsupported short move edit.');
	const move = ts.isMethodDeclaration(member)
		? member.getText().slice(0, member.name.getStart() - member.getStart()) +
			'move' +
			member.getText().slice(member.name.end - member.getStart())
		: `move: ${valueOf(member)!.getText()}`;
	const config = `{ ${move}, ${extra} }`;
	return [
		ts.isPropertyAssignment(member)
			? replace(member.initializer, config)
			: replace(member, `${name(key)}: ${config}`)
	];
}

function changes(
	syntax: Syntax,
	anchor: Anchor,
	change: Change,
	anchors: Map<string, Anchor>,
	rules: Rules
): Patch[] {
	const { entry, kind, obj, implicit } = anchor;
	const path = (key: string) => (kind === 'turn' && implicit ? ['turn', key] : [key]);
	if ('rule' in change) {
		const key = change.rule;
		const current = rules[key];
		if (!current || (kind === 'phase' && implicit)) throw new Error('Choose an editable rule.');
		const text = change.text.trim();
		if (text === current.text && !change.review) return [];
		const review = current.status === 'implemented' || current.status === 'review';
		const spec = text || review ? JSON.stringify({ text, needsReview: review || undefined }) : '';
		if (!obj && kind === 'move' && ts.isObjectLiteralElementLike(entry))
			return shortMove(entry, change, spec);
		if (!obj) throw new Error('This rule is read-only.');
		// A newly specified condition must never silently run as a fallback.
		const when = key === 'when' && field(obj, 'when');
		if (key === 'when' && text && !when && !field(obj, 'metadata'))
			return append(obj, `metadata: { rules: { when: ${spec} } }, when: ${placeholder('when')}`);
		const patches = set(syntax, obj, [...path('metadata'), 'rules', key], spec);
		if (key === 'when' && text && !when)
			patches.push(...set(syntax, obj, ['when'], placeholder('when')));
		if (when && !text && current.status === 'missing')
			patches.push(...set(syntax, obj, ['when'], ''));
		return patches;
	}
	if ('start' in change) {
		if (kind !== 'phase' || implicit || !anchor.phases) throw new Error('Choose a named phase.');
		const patches: Patch[] = [];
		for (const phase of anchor.phases.values()) {
			const config = anchors.get(phase.id)?.obj;
			if (!config || !syntax.editable(config))
				throw new Error('The starting phase is managed by the implementation.');
			const start = field(config, 'start');
			const resolved = syntax.resolve(start);
			if (
				start &&
				resolved?.kind !== ts.SyntaxKind.TrueKeyword &&
				resolved?.kind !== ts.SyntaxKind.FalseKeyword
			)
				throw new Error('The starting phase is managed by the implementation.');
			if (phase === anchor.phase || phase.start)
				patches.push(...set(syntax, config, ['start'], phase === anchor.phase ? 'true' : 'false'));
		}
		return patches;
	}
	if ('remove' in change) {
		if (kind === 'game' || implicit)
			throw new Error('Cannot remove the game or its implicit phase.');
		return remove(entry);
	}
	if ('shift' in change) {
		const list = entry.parent;
		if (kind !== 'transition' || !ts.isArrayLiteralExpression(list) || !ts.isExpression(entry))
			throw new Error('Only array transitions have priority.');
		const other = list.elements[list.elements.indexOf(entry) + change.shift];
		if (!other) throw new Error('Already at the end of the list.');
		const adjacent = object(syntax, other);
		if (!syntax.string(field(adjacent, 'event')))
			throw new Error('Cannot reorder across a dynamic transition.');
		return [replace(entry, other.getText()), replace(other, entry.getText())];
	}
	if (!obj) {
		if (kind === 'move' && ts.isObjectLiteralElementLike(entry)) return shortMove(entry, change);
		throw new Error('No editable object.');
	}
	if ('input' in change && kind === 'move') {
		return set(
			syntax,
			obj,
			['inputs', change.input.key],
			change.removeInput ? '' : inputValue(change.input)
		);
	}
	if ('participation' in change) {
		const { participation: scope, stage, seats } = change;
		const turn = kind === 'turn';
		if (
			!turn &&
			!(kind === 'transition' && syntax.string(field(obj, 'event')) === 'setActivePlayers')
		)
			throw new Error('Choose a turn or a participation change.');
		if (
			scope === 'specificPlayers' &&
			(!seats?.length || seats.some((seat) => !/^(0|[1-9]\d*)$/.test(seat)))
		)
			throw new Error('Enter seat numbers separated by commas.');
		const value =
			scope === 'specificPlayers'
				? { value: Object.fromEntries(seats!.map((seat) => [seat, stage])) }
				: { [scope]: stage };
		return set(
			syntax,
			obj,
			path(turn ? 'activePlayers' : 'players'),
			turn && scope === 'currentPlayer' && stage === null ? '' : JSON.stringify(value)
		);
	}
	if ('preset' in change) {
		if (kind !== 'turn') throw new Error('Choose a turn to edit its order.');
		const { value, insert } = presetOrder(syntax, change.preset);
		const patches = set(syntax, obj, path('order'), value);
		if (insert) patches.push(insert);
		return patches;
	}
	if ('add' in change) {
		const { key, add } = change;
		if (kind === 'game' && add === 'phase') {
			const phases = field(obj, 'phases');
			const first = !phases || !object(syntax, phases).properties.length;
			return set(syntax, obj, ['phases', key], first ? '{ start: true }' : '{}', true);
		}
		if (kind === 'phase' && add === 'stage')
			return set(syntax, obj, ['turn', 'stages', key], '{}', true);
		if ((kind === 'phase' || kind === 'stage') && add === 'move')
			return set(syntax, obj, ['moves', key], `{ move: ${placeholder('move')} }`, true);
		if (kind === 'move' && add === 'transition') {
			const list = field(obj, 'transitions');
			if (!list) return set(syntax, obj, ['transitions'], `[${transition(key)}]`);
			const array = syntax.resolve(list);
			if (!array || !ts.isArrayLiteralExpression(array) || !syntax.editable(array))
				throw new Error('Cannot append to shared or dynamic transitions.');
			return append(array, transition(key));
		}
		throw new Error(`Cannot add ${add} to ${kind}.`);
	}
	if (!('field' in change)) throw new Error('Choose a move.');
	const { field: key, value } = change;
	const raw = value.trim();
	if (kind === 'game' && (key === 'minPlayers' || key === 'maxPlayers')) {
		const other = syntax.resolve(field(obj, key === 'minPlayers' ? 'maxPlayers' : 'minPlayers'));
		if (raw && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1))
			throw new Error('Enter a positive number of players.');
		if (
			raw &&
			other &&
			ts.isNumericLiteral(other) &&
			(key === 'minPlayers' ? Number(raw) > Number(other.text) : Number(raw) < Number(other.text))
		)
			throw new Error('Minimum players cannot exceed maximum players.');
		return set(syntax, obj, [key], raw ? String(Number(raw)) : '');
	}
	if (kind === 'turn') {
		if (key === 'minMoves' || key === 'maxMoves') {
			if (!implicit && field(obj, 'moveLimit'))
				throw new Error('This game uses a single shared move limit.');
			if (
				raw &&
				(!/^\d+$/.test(raw) ||
					!Number.isSafeInteger(Number(raw)) ||
					(key === 'maxMoves' && Number(raw) < 1))
			)
				throw new Error('Use a whole number (maximum at least 1), or clear the limit.');
			const other =
				!implicit && syntax.resolve(field(obj, key === 'minMoves' ? 'maxMoves' : 'minMoves'));
			if (
				raw &&
				other &&
				ts.isNumericLiteral(other) &&
				(key === 'minMoves' ? Number(raw) > Number(other.text) : Number(raw) < Number(other.text))
			)
				throw new Error('Minimum moves cannot exceed maximum moves.');
			return set(syntax, obj, path(key), raw ? String(Number(raw)) : '');
		}
	}
	if ((kind === 'phase' || kind === 'stage') && !implicit && key === 'next')
		return set(syntax, obj, [key], raw ? JSON.stringify(value) : '');
	if (kind === 'next' && key === 'target' && raw)
		return set(syntax, obj, ['next'], JSON.stringify(value));
	if (kind === 'transition') {
		if (key === 'event') return eventChange(syntax, anchor, raw);
		if (key === 'label' || key === 'description')
			return set(syntax, obj, [key], raw ? JSON.stringify(value) : '');
		const event = syntax.string(field(obj, 'event'));
		if (key === 'target' && raw && (event === 'setPhase' || event === 'setStage'))
			return set(syntax, obj, [key], JSON.stringify(value));
	}
	if (
		metadataFields.includes(key) &&
		(!implicit || kind === 'turn') &&
		['game', 'phase', 'turn', 'stage', 'move'].includes(kind)
	)
		return set(syntax, obj, [...path('metadata'), key], raw ? JSON.stringify(value) : '');
	throw new Error(`Cannot edit ${key} on ${kind} or clear a required field.`);
}

// A game without named phases runs its moves and turn at the game level.
// Give that same play loop a phase before adding phase-specific rules or a
// sibling. Move the original members verbatim; game setup and endIf stay put.
export function materializePhase(syntax: Syntax, game: Obj) {
	const members = game.properties.filter((p) => ['turn', 'moves'].includes(keyOf(p) ?? ''));
	const config = `{ ${['start: true', ...members.map((p) => p.getText())].join(', ')} }`;
	const patches: Patch[] = [];
	if (members.length && !field(game, 'phases')) {
		patches.push(replace(members.shift()!, `phases: { ${name(defaultPhaseName)}: ${config} }`));
	} else {
		patches.push(...set(syntax, game, ['phases', defaultPhaseName], config, true));
	}
	for (const member of members) patches.push(...remove(member));
	return applyPatches(syntax, patches);
}

export function applyChange(
	syntax: Syntax,
	anchor: Anchor,
	change: Change,
	anchors: Map<string, Anchor>,
	rules: Rules
) {
	return applyPatches(syntax, changes(syntax, anchor, change, anchors, rules));
}

function applyPatches(syntax: Syntax, patches: Patch[]) {
	let source = syntax.file.text;
	// Work backwards so offsets stay in the coordinate space of the original file.
	for (const { start, end, text } of patches.reverse().sort((a, b) => b.start - a.start))
		source = source.slice(0, start) + text + source.slice(end);
	const errors = diagnostics(parseSource(source));
	if (errors.length) throw new Error(errors[0]);
	return syntax.bare ? source.slice(1, -1) : source;
}
