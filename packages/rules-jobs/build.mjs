import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import esbuild from 'esbuild';
import ts from 'typescript';
import { check, integer, parseJson, shape } from './protocol.mjs';

const sourceLimit = 2 * 1024 * 1024;
const headerLimit = 64 * 1024;
const game = 'game.ts';
const setup = 'setup/setup.generated.ts';
const contract = '@digitable/rules-runtime';
const modules = new Map([
	['boardgame.io', 'main'],
	['boardgame.io/core', 'engine/packages/core'],
	['@svg-table/table', 'table/index'],
	['@svg-table/table/setup', 'table/setup']
]);

async function readProject() {
	const bytes = Buffer.alloc(4 + headerLimit + sourceLimit);
	let length = 0;
	for await (const chunk of process.stdin) {
		check(length + chunk.length <= bytes.length);
		bytes.set(chunk, length);
		length += chunk.length;
	}
	const header = bytes.readUInt32BE();
	integer(header, 1, headerLimit);
	let offset = 4 + header;
	integer(length - offset, 1, sourceLimit);
	const input = parseJson(bytes.subarray(4, offset), headerLimit);
	shape(input, ['files']);
	check(Array.isArray(input.files) && input.files.length === 2);
	const sources = new Map();
	for (const file of input.files) {
		shape(file, ['path', 'bytes']);
		check((file.path === game || file.path === setup) && !sources.has(file.path));
		integer(file.bytes, 1, length - offset);
		const text = new TextDecoder('utf-8', { fatal: true }).decode(
			bytes.subarray(offset, offset + file.bytes)
		);
		sources.set(file.path, text);
		offset += file.bytes;
	}
	check(offset === length);
	return sources;
}

// Inspect both files *before* transpilation: unused imports, re-exports,
// type references and unreachable import() calls can disappear during emit.
function checkImports(file) {
	check(!file.referencedFiles.length && !file.typeReferenceDirectives.length);
	check(!file.libReferenceDirectives.length && !file.hasNoDefaultLib);
	check(!file.commentDirectives?.length && !file.checkJsDirective);
	function visit(node) {
		check(node.kind !== ts.SyntaxKind.ImportKeyword && !ts.isImportTypeNode(node));
		check(!ts.isImportEqualsDeclaration(node) && !ts.isModuleDeclaration(node));
		check(!ts.isIdentifier(node) || node.text !== 'require');
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
			const name = node.moduleSpecifier.text;
			check(!node.attributes && ts.isStringLiteral(node.moduleSpecifier));
			if (name === contract) {
				const clause = node.importClause;
				const bindings = clause?.namedBindings;
				check(
					ts.isImportDeclaration(node) &&
						(clause?.isTypeOnly ||
							(!clause?.name &&
								bindings &&
								ts.isNamedImports(bindings) &&
								bindings.elements.length &&
								bindings.elements.every((item) => item.isTypeOnly)))
				);
			} else {
				check(
					modules.has(name) || (file.fileName === '/game.ts' && name === './setup/setup.generated')
				);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
}

function typecheck(sources) {
	// Like the editor, give the compiler a virtual root. Neither module
	// resolution nor triple-slash directives can ask the OS for a user path.
	const files = new Map();
	for (const [name, text] of sources) files.set('/' + name, text);
	files.set(
		'/entry.ts',
		`
		import * as authored from './game';
		import type { TableGame } from '@digitable/rules-runtime';
		const exports: { default?: TableGame<any>; game?: TableGame<any> } = authored;
	`
	);
	const types = join(import.meta.dirname, 'libraries/types');
	for (const name of readdirSync(types, { recursive: true })) {
		if (name.endsWith('.d.ts')) files.set('/' + name, readFileSync(join(types, name), 'utf8'));
	}
	const lib = join(import.meta.dirname, 'node_modules/typescript/lib');
	for (const name of readdirSync(lib)) {
		if (/^lib\.(es|decorators).*\.d\.ts$/.test(name)) {
			files.set('/' + name, readFileSync(join(lib, name), 'utf8'));
		}
	}
	const options = {
		noEmit: true,
		strict: true,
		skipLibCheck: true,
		types: [],
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		paths: {
			...Object.fromEntries([...modules].map(([name, path]) => [name, [`/${path}.d.ts`]])),
			[contract]: ['/runtime/contract.d.ts']
		}
	};
	const host = {
		getCurrentDirectory: () => '/',
		getDefaultLibFileName: () => '/lib.es2022.d.ts',
		getCanonicalFileName: (name) => name,
		useCaseSensitiveFileNames: () => true,
		getNewLine: () => '\n',
		writeFile: () => {},
		fileExists: (name) => files.has(name),
		readFile: (name) => files.get(name),
		getSourceFile(name, version) {
			const text = files.get(name);
			if (text === undefined) return;
			const file = ts.createSourceFile(name, text, version);
			if (sources.has(name.slice(1))) checkImports(file);
			return file;
		}
	};
	const program = ts.createProgram(['/entry.ts', '/game.ts', '/' + setup], options, host);
	check(ts.getPreEmitDiagnostics(program).length === 0);
	const checker = program.getTypeChecker();
	const exports = checker.getExportsOfModule(
		checker.getSymbolAtLocation(program.getSourceFile('/game.ts'))
	);
	const name = exports.some((symbol) => symbol.name === 'default') ? 'default' : 'game';
	check(exports.some((symbol) => symbol.name === name));
	return name;
}

async function bundle(sources, name) {
	const js = join(import.meta.dirname, 'libraries/js');
	const result = await esbuild.build({
		stdin: {
			contents: `import { createRuntime } from "runtime";
				import { ${name} as game } from "project";
				export default createRuntime(game);`
		},
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
		logLevel: 'silent',
		legalComments: 'none',
		minifyWhitespace: true,
		tsconfigRaw: {},
		plugins: [
			{
				name: 'pinned-project',
				setup(builder) {
					builder.onResolve({ filter: /^(project|runtime)$/ }, ({ path, importer }) => {
						check(importer === '<stdin>');
						return path === 'project'
							? { path: game, namespace: 'project' }
							: { path: join(js, 'runtime/index.js') };
					});
					builder.onResolve({ filter: /.*/, namespace: 'project' }, ({ path, kind, importer }) => {
						check(kind === 'import-statement');
						if (importer === game && path === './setup/setup.generated') {
							return { path: setup, namespace: 'project' };
						}
						check(modules.has(path));
						return { path: join(js, modules.get(path) + '.js') };
					});
					builder.onLoad({ filter: /.*/, namespace: 'project' }, ({ path }) => ({
						contents: sources.get(path),
						loader: 'ts'
					}));
				}
			}
		]
	});
	check(!result.warnings.length && result.outputFiles.length === 1);
	const bytes = result.outputFiles[0].contents;
	integer(bytes.length, 1, 4 * 1024 * 1024);
	return bytes;
}

try {
	const project = await readProject();
	const name = typecheck(project);
	process.stdout.write(await bundle(project, name));
} catch {
	// Diagnostics can quote source. The broker only needs success or failure.
	process.exitCode = 1;
}
