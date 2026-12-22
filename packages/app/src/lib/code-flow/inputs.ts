import ts from 'typescript';
import { field, keyOf, valueOf, type Syntax } from './syntax';

export const inputTypes = {
	string: 'Text',
	integer: 'Whole number',
	number: 'Number',
	boolean: 'Yes or no',
	component: 'Game piece',
	select: 'List of options'
};

export interface Choice {
	key: string;
	type: keyof typeof inputTypes;
	label?: string;
	source?: string;
	min?: number;
	max?: number;
	options?: string[];
}

// Only offer structured edits for fully understood descriptors. In particular,
// never serialize an expression, spread or shared options list back as a literal.
export function readInputs(syntax: Syntax, raw?: ts.Node): Choice[] | undefined {
	if (!raw) return [];
	if (!ts.isObjectLiteralExpression(raw)) return;
	const inputs = syntax.object(raw, 'inputs');
	if (!inputs) return;
	const result: Choice[] = [];
	for (const member of inputs.properties) {
		const value = valueOf(member)!;
		if (!ts.isObjectLiteralExpression(value)) return;
		const config = syntax.object(value, 'input');
		if (!config) return;
		const type = field(config, 'type');
		if (!type || !ts.isStringLiteralLike(type) || !Object.hasOwn(inputTypes, type.text)) return;
		const choice: Choice = { key: keyOf(member)!, type: type.text as Choice['type'] };
		for (const property of config.properties) {
			const key = keyOf(property);
			const v = valueOf(property)!;
			if (key === 'type') continue;
			if ((key === 'label' || key === 'source') && ts.isStringLiteralLike(v)) choice[key] = v.text;
			else if ((key === 'min' || key === 'max') && /^-?\d+(\.\d+)?$/.test(v.getText()))
				choice[key] = Number(v.getText());
			else if (
				key === 'options' &&
				ts.isArrayLiteralExpression(v) &&
				v.elements.every(ts.isStringLiteralLike)
			)
				choice.options = v.elements.map((option) => syntax.string(option)!);
			else return;
		}
		result.push(choice);
	}
	return result;
}

export function inputValue({ key, ...input }: Choice) {
	if (!key.trim() || key === '__proto__') throw new Error('Choose a different input name.');
	if (input.min !== undefined && input.max !== undefined && input.min > input.max)
		throw new Error('Minimum must not exceed maximum.');
	if (input.type === 'select' && !input.options?.length)
		throw new Error('Add at least one option.');
	return JSON.stringify(input);
}
