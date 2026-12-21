import ts from 'typescript';
import { parseSource, propertyName } from './facts';

export type Obj = ts.ObjectLiteralExpression;
export type List = Obj | ts.ArrayLiteralExpression;

export function diagnostics(file: ts.SourceFile) {
	// createSourceFile exposes parser diagnostics without a Program or file-system host.
	return (file as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.map(
		(d) => {
			const { line, character } = file.getLineAndCharacterOfPosition(d.start ?? 0);
			return `${line + 1}:${character + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
		}
	);
}

function unwrap(node: ts.Node) {
	while (
		ts.isParenthesizedExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isTypeAssertionExpression(node) ||
		ts.isNonNullExpression(node)
	)
		node = node.expression;
	return node;
}

export function keyOf(member: ts.ObjectLiteralElementLike) {
	const name = member.name;
	if (name && ts.isNumericLiteral(name)) return name.text;
	if (name && ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression))
		return name.expression.text;
	return propertyName(name);
}

export function memberOf(obj: Obj | undefined, key: string) {
	return obj?.properties.find((member) => keyOf(member) === key);
}

export function valueOf(member?: ts.Node) {
	if (!member) return;
	if (ts.isPropertyAssignment(member)) return member.initializer;
	if (ts.isShorthandPropertyAssignment(member)) return member.name;
	return member;
}

export function field(obj: Obj | undefined, key: string) {
	return valueOf(memberOf(obj, key));
}

/** Only follow module-level const references. Never expand calls, imports or getters. */
export class Syntax {
	readonly file: ts.SourceFile;
	readonly bare: boolean;
	readonly issues: string[];
	private bindings = new Map<string, ts.Node | undefined>();
	private visited = new Set<List>();
	private unsafe = new Set<List>();

	constructor(source: string) {
		// In statement position a bare object would parse as a labelled block.
		this.bare = source.trimStart().startsWith('{') && source.trimEnd().endsWith('}');
		this.file = parseSource(this.bare ? `(${source})` : source);
		this.issues = diagnostics(this.file);
		for (const statement of this.file.statements) {
			if (
				ts.isVariableStatement(statement) &&
				statement.declarationList.flags & ts.NodeFlags.Const
			) {
				for (const decl of statement.declarationList.declarations)
					if (ts.isIdentifier(decl.name)) this.bind(decl.name.text, decl.initializer);
			} else if (ts.isFunctionDeclaration(statement) && statement.name && statement.body)
				this.bind(statement.name.text, statement);
		}
	}

	private bind(name: string, value?: ts.Node) {
		this.bindings.set(name, this.bindings.has(name) ? undefined : value);
	}

	resolve(node?: ts.Node): ts.Node | undefined {
		const seen = new Set<string>();
		while (node) {
			node = unwrap(node);
			if (!ts.isIdentifier(node) || !this.bindings.has(node.text)) return node;
			if (seen.has(node.text)) return;
			seen.add(node.text);
			node = this.bindings.get(node.text);
		}
	}

	string(node?: ts.Node) {
		const value = this.resolve(node);
		if (value && ts.isStringLiteralLike(value)) return value.text;
	}

	// Prefer explicit game/default exports over structural matches, e.g. helper
	// constants containing their own moves. Two distinct candidates are ambiguous.
	game() {
		const explicit = new Set<ts.Node>();
		const exported = new Set<ts.Node>();
		const local = new Set<ts.Node>();
		const objects = new Set<ts.Node>();
		const candidate = (
			value: ts.Node | undefined,
			name: string,
			isExport: boolean,
			typed = false
		) => {
			if (!value) return;
			const obj = this.resolve(value);
			const game = name === 'default' || name.toLowerCase() === 'game' || typed;
			if (game) (isExport ? explicit : local).add(obj ?? value);
			else if (
				obj &&
				ts.isObjectLiteralExpression(obj) &&
				['phases', 'moves', 'turn', 'setup'].some((key) => memberOf(obj, key))
			)
				(isExport ? exported : objects).add(obj);
		};
		for (const statement of this.file.statements) {
			if (ts.isExportAssignment(statement)) candidate(statement.expression, 'default', true);
			if (
				ts.isExportDeclaration(statement) &&
				!statement.moduleSpecifier &&
				statement.exportClause &&
				ts.isNamedExports(statement.exportClause)
			)
				for (const spec of statement.exportClause.elements)
					if (!spec.isTypeOnly)
						candidate(
							this.bindings.get((spec.propertyName ?? spec.name).text),
							spec.name.text,
							true
						);
			if (ts.isVariableStatement(statement)) {
				const isExport = !!statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
				for (const decl of statement.declarationList.declarations) {
					if (!ts.isIdentifier(decl.name)) continue;
					const type =
						decl.type ??
						(decl.initializer && ts.isSatisfiesExpression(decl.initializer)
							? decl.initializer.type
							: undefined);
					candidate(
						this.bindings.get(decl.name.text),
						decl.name.text,
						isExport,
						!!type && ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Game'
					);
				}
			}
			if (
				ts.isExpressionStatement(statement) &&
				ts.isObjectLiteralExpression(unwrap(statement.expression))
			)
				local.add(unwrap(statement.expression));
		}
		const choices = [explicit, local, exported, objects].find((set) => set.size) ?? objects;
		if (choices.size !== 1) {
			this.issues.push(choices.size ? 'Ambiguous game exports.' : 'No static game object found.');
			return;
		}
		return this.object([...choices][0], 'game');
	}

	private visit(list: List, path: string) {
		if (this.visited.has(list)) {
			this.unsafe.add(list);
			this.issues.push(`${path}: shared configuration is read-only.`);
		}
		this.visited.add(list);
	}

	editable(node?: ts.Node) {
		while (node) {
			if (
				(ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) &&
				this.unsafe.has(node)
			)
				return false;
			node = node.parent;
		}
		return true;
	}

	object(node: ts.Node | undefined, path: string) {
		if (!node) return;
		const obj = this.resolve(node);
		if (!obj || !ts.isObjectLiteralExpression(obj)) {
			this.issues.push(`${path}: expected a static object; custom code.`);
			return;
		}
		this.visit(obj, path);
		const keys = new Set<string>();
		for (const member of obj.properties) {
			const key = keyOf(member);
			if (key === undefined || keys.has(key) || key === '__proto__' || ts.isAccessor(member)) {
				this.issues.push(`${path}: spread, computed, duplicate or accessor property; custom code.`);
				this.unsafe.add(obj);
				return;
			}
			keys.add(key);
		}
		return obj;
	}

	array(node: ts.Node | undefined, path: string) {
		if (!node) return;
		const list = this.resolve(node);
		if (!list || !ts.isArrayLiteralExpression(list)) {
			this.issues.push(`${path}: expected a static array; custom code.`);
			return;
		}
		this.visit(list, path);
		if (list.elements.some((e) => ts.isSpreadElement(e) || ts.isOmittedExpression(e))) {
			this.unsafe.add(list);
			this.issues.push(`${path}: spread or missing entries; custom code.`);
			return;
		}
		return list;
	}
}
