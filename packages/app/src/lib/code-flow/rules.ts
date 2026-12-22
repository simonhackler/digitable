import ts from 'typescript';
import { field, type Obj, type Syntax } from './syntax';

export const ruleTitles = {
	setup: 'Game setup',
	playerView: 'What each player can see',
	onBegin: 'At the start',
	onMove: 'After each move',
	endIf: 'End condition',
	onEnd: 'At the end',
	next: 'How to choose the next phase',
	order: 'Custom turn order',
	move: 'Move rules',
	enumerate: 'Available choices',
	when: 'Transition condition'
};
export type RuleKey = keyof typeof ruleTitles;
export function ruleTitle(key: RuleKey, kind?: string) {
	if (kind) {
		if (key === 'endIf') return `End ${kind} if`;
		if (key === 'onBegin') return `At ${kind} start`;
		if (key === 'onEnd') return `At ${kind} end`;
	}
	return ruleTitles[key];
}
export const ruleKeys = {
	game: ['setup', 'playerView', 'endIf', 'onEnd'],
	phase: ['onBegin', 'endIf', 'onEnd', 'next'],
	turn: ['order', 'onBegin', 'onMove', 'endIf', 'onEnd'],
	move: ['move', 'enumerate'],
	transition: ['when'],
	stage: []
} as const;
export const statusLabels = {
	empty: 'Not specified',
	missing: 'Needs implementation',
	implemented: 'Implemented',
	review: 'Needs review'
};
export interface Rule {
	text: string;
	status: keyof typeof statusLabels;
}
export type Rules = Partial<Record<RuleKey, Rule>>;

export function placeholder(kind: 'move' | 'when') {
	return `() => { throw new Error('Unimplemented ${kind === 'move' ? 'move' : 'condition'}'); }`;
}

// Recognize only the generated throwing scaffolds. A no-op move can be a
// deliberate implementation (for example, passing control to another seat).
function scaffold(value: ts.Node) {
	if (!ts.isArrowFunction(value) || !ts.isBlock(value.body)) return false;
	const [statement] = value.body.statements;
	if (value.body.statements.length !== 1 || !ts.isThrowStatement(statement)) return false;
	const error = statement.expression;
	if (!ts.isNewExpression(error) || error.expression.getText() !== 'Error') return false;
	const message = error.arguments?.[0];
	return (
		message &&
		ts.isStringLiteralLike(message) &&
		/^Unimplemented (move|condition)$/.test(message.text)
	);
}

export function readRules(
	syntax: Syntax,
	kind: keyof typeof ruleKeys,
	obj: Obj | undefined,
	meta: Obj | undefined,
	path: string,
	shortMove?: ts.Node
) {
	const rules: Rules = {};
	const specs = syntax.object(field(meta, 'rules'), `${path}.rules`);
	for (const key of ruleKeys[kind]) {
		const spec = syntax.object(field(specs, key), `${path}.rules.${key}`);
		const text = syntax.string(field(spec, 'text')) ?? '';
		const review = syntax.resolve(field(spec, 'needsReview'))?.kind === ts.SyntaxKind.TrueKeyword;
		const value = syntax.resolve(key === 'move' && shortMove ? shortMove : field(obj, key));
		const stub = value && scaffold(value);
		let status: Rule['status'] = 'empty';
		if (
			value &&
			!stub &&
			value.getText() !== 'undefined' &&
			!(key === 'next' && ts.isStringLiteralLike(value))
		)
			status = review ? 'review' : 'implemented';
		else if (text || key === 'move' || stub) status = 'missing';
		rules[key] = { text, status };
	}
	return rules;
}

export function ruleCaption(rule: Rule | undefined, fallback: string) {
	const text = rule?.text.trim().replace(/\s+/g, ' ');
	if (!text) return fallback;
	return text.length > 72 ? `${text.slice(0, 69)}…` : text;
}
