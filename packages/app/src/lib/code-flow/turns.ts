import ts from 'typescript';
import type { BuilderNode, BuilderTurnOrderKind } from './types';
import { field, type Obj, type Syntax } from './syntax';

export const orders = {
	default: 'Clockwise · Next player starts',
	reset: 'Clockwise · Seat 0 starts',
	continue: 'Clockwise · Last player starts',
	once: 'Clockwise · One pass from seat 0',
	reverse: 'Counterclockwise · Seat 0 starts',
	random: 'Clockwise · Random starter',
	randomReverse: 'Counterclockwise · Random starter'
} as const;
export type Preset = keyof typeof orders;

const clockwise = '({ ctx }) => (ctx.playOrderPos + 1) % ctx.playOrder.length';
const reverse = '({ ctx }) => (ctx.playOrderPos + ctx.playOrder.length - 1) % ctx.playOrder.length';
const random = '({ random, ctx }) => random.Die(ctx.numPlayers) - 1';
const generated = {
	reverse: `{ first: () => 0, next: ${reverse} }`,
	random: `{ first: ${random}, next: ${clockwise} }`,
	randomReverse: `{ first: ${random}, next: ${reverse} }`
};

const presets = {
	default: 'DEFAULT',
	reset: 'RESET',
	continue: 'CONTINUE',
	once: 'ONCE',
	custom: 'CUSTOM',
	customFrom: 'CUSTOM_FROM'
};

export interface TurnFields {
	dynamicTurn?: boolean;
	preset?: Preset;
	order?: string;
	first?: string;
	next?: string;
	playOrder?: string;
	minMoves?: string;
	maxMoves?: string;
}

function orderImport(file: ts.SourceFile) {
	for (const stmt of file.statements) {
		if (
			!ts.isImportDeclaration(stmt) ||
			!ts.isStringLiteral(stmt.moduleSpecifier) ||
			!['boardgame.io/core', 'boardgame.io'].includes(stmt.moduleSpecifier.text) ||
			stmt.importClause?.isTypeOnly
		)
			continue;
		const bindings = stmt.importClause?.namedBindings;
		if (!bindings || !ts.isNamedImports(bindings)) continue;
		for (const member of bindings.elements) {
			if (!member.isTypeOnly && (member.propertyName ?? member.name).text === 'TurnOrder')
				return member.name.text;
		}
	}
}

export function turnFields(syntax: Syntax, obj: Obj | undefined, turn: BuilderNode): TurnFields {
	const fields: TurnFields = {};
	for (const key of ['minMoves', 'maxMoves'] as const) {
		const raw = field(obj, key) ?? field(obj, 'moveLimit');
		const value = syntax.resolve(raw);
		fields[key] = raw?.getText();
		if (value && ts.isNumericLiteral(value)) turn[key] = Number(value.text);
	}
	const raw = field(obj, 'order');
	fields.order = raw?.getText();
	const order = syntax.resolve(raw);
	if (!raw) turn.turnOrder = { kind: 'default' };
	else if (order && ts.isObjectLiteralExpression(order)) {
		const config = syntax.object(order, `${turn.id}.order`);
		if (config) {
			fields.first = field(config, 'first')?.getText();
			fields.next = field(config, 'next')?.getText();
			fields.playOrder = field(config, 'playOrder')?.getText();
			turn.turnOrder = { kind: 'customFunction', first: fields.first, next: fields.next };
		}
	} else if (order) {
		const callee = ts.isCallExpression(order) ? order.expression : order;
		if (
			ts.isPropertyAccessExpression(callee) &&
			callee.expression.getText() === orderImport(syntax.file)
		) {
			for (const [kind, name] of Object.entries(presets))
				if (callee.name.text === name) turn.turnOrder = { kind: kind as BuilderTurnOrderKind };
		}
	}
	const kind = turn.turnOrder?.kind;
	if (kind && kind in orders) fields.preset = kind as Preset;
	else if (raw) {
		for (const [preset, value] of Object.entries(generated))
			if (raw.getText().replace(/\s/g, '') === value.replace(/\s/g, ''))
				fields.preset = preset as Preset;
	}
	return fields;
}

export function presetOrder(syntax: Syntax, kind: Preset) {
	if (kind === 'default') return { value: '' };
	if (kind === 'reverse' || kind === 'random' || kind === 'randomReverse')
		return { value: generated[kind] };
	const file = syntax.file;
	let binding = orderImport(file);
	let insert;
	if (!binding) {
		if (syntax.bare) throw new Error('Export the game before adding a TurnOrder import.');
		binding = 'TurnOrder';
		while (new RegExp(`\\b${binding}\\b`).test(file.text)) binding = `Game${binding}`;
		const specifier = binding === 'TurnOrder' ? binding : `TurnOrder as ${binding}`;
		const start = file.statements[0].getStart();
		const newline = file.text.includes('\r\n') ? '\r\n' : '\n';
		insert = {
			start,
			end: start,
			text: `import { ${specifier} } from 'boardgame.io/core';${newline}`
		};
	}
	return { value: `${binding}.${presets[kind]}`, insert };
}

export function orderSummary(turn: BuilderNode, fields: TurnFields) {
	const kind = turn.turnOrder?.kind;
	if (fields.preset) return fields.preset === 'default' ? 'Clockwise' : orders[fields.preset];
	if (!kind) return 'Custom order';
	if (kind === 'customFunction') {
		const step = fields.next?.replace(/\s/g, '');
		if (step === '({ctx})=>(ctx.playOrderPos+1)%ctx.playOrder.length')
			return fields.playOrder ? 'Cycle seat list' : 'Clockwise';
		return 'Custom order';
	}
	if (kind === 'default') return 'Clockwise';
	return 'Custom order';
}

export function limitSummary(turn: BuilderNode, fields: TurnFields) {
	if (fields.dynamicTurn) return 'Custom limits';
	if (
		(fields.minMoves && turn.minMoves === undefined) ||
		(fields.maxMoves && turn.maxMoves === undefined)
	)
		return 'Custom limits';
	const min = turn.minMoves;
	const max = turn.maxMoves;
	if (max && min === max) return `${max} move${max === 1 ? '' : 's'} per turn`;
	return [min && `Min ${min}`, max ? `Max ${max} move${max === 1 ? '' : 's'}` : 'Unlimited moves']
		.filter(Boolean)
		.join(' · ');
}

const hookDefaults = {
	setup: 'Prepare the game',
	playerView: 'Private information',
	onBegin: 'Run starting actions',
	onMove: 'Apply move effects',
	onEnd: 'Run closing actions',
	endIf: 'Custom condition',
	next: 'Choose by rule'
};

export type HookField = keyof typeof hookDefaults;

export function hookLabel(value: string, field: HookField) {
	const name = value.match(/^function\s+(\w+)/)?.[1] ?? value;
	if (!/^[a-zA-Z]\w*$/.test(name) || name === field) return hookDefaults[field];
	const words = name
		.replace(/_+/g, ' ')
		.replace(/([a-z])([A-Z])/g, '$1 $2')
		.toLowerCase();
	return words[0].toUpperCase() + words.slice(1);
}
