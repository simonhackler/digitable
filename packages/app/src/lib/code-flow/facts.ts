import ts from 'typescript';

export function parseSource(source: string) {
	return ts.createSourceFile('rules.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function propertyName(node: ts.Node | undefined): string | undefined {
	return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined;
}

/** Report imperative event calls without inferring which branches execute. */
export function sourceFacts(root: ts.Node) {
	const events = new Set<string>();
	const body = ts.isFunctionLike(root) && 'body' in root ? root.body : root;

	function visit(node: ts.Node) {
		// Nested functions do not describe the enclosing hook's flow.
		if (
			node !== body &&
			(ts.isFunctionDeclaration(node) ||
				ts.isFunctionExpression(node) ||
				ts.isArrowFunction(node) ||
				ts.isMethodDeclaration(node))
		)
			return;
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			const owner = node.expression.expression;
			if (
				(ts.isIdentifier(owner) && owner.text === 'events') ||
				(ts.isPropertyAccessExpression(owner) && owner.name.text === 'events')
			)
				events.add(node.expression.name.text);
		}
		ts.forEachChild(node, visit);
	}

	if (body) visit(body);
	return { events: [...events] };
}
