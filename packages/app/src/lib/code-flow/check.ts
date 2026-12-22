import ts from 'typescript';
import contract from 'boardgame-server/src/rules/contract.ts?raw';

// Keep the declaration libraries out of the editor's initial bundle. Only
// these modules and the current project's two source strings are resolvable.
const engine = import.meta.glob<string>('/node_modules/boardgame.io/dist/types/**/*.d.ts', {
	exhaustive: true,
	query: '?raw',
	import: 'default',
	eager: true
});
const libraries = import.meta.glob<string>(
	'/node_modules/typescript/lib/lib.{es5,es201[5-9]*,es202[0-2]*,decorators*}.d.ts',
	{ exhaustive: true, query: '?raw', import: 'default', eager: true }
);
const table = import.meta.glob<string>('../../../../table/src/*.ts', {
	query: '?raw',
	import: 'default',
	eager: true
});
const files = new Map<string, string>([
	['/contract.ts', contract],
	...Object.entries({ ...engine, ...libraries, ...table }).map(([name, text]): [string, string] => [
		name
			.replace('/node_modules/boardgame.io/dist/types/', '/engine/')
			.replace('/node_modules/typescript/lib/', '/')
			.replace('../../../../table/src/', '/table/'),
		text
	])
]);
const parsed = new Map<string, ts.SourceFile>();

export function checkSource(source: string, setup: string | undefined) {
	const options: ts.CompilerOptions = {
		noEmit: true,
		strict: true,
		types: [],
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		paths: {
			'boardgame.io': ['/engine/packages/main.d.ts'],
			'boardgame.io/*': ['/engine/packages/*.d.ts'],
			'@svg-table/table': ['/table/index.ts'],
			'@svg-table/table/*': ['/table/*.ts'],
			'boardgame-server/src/rules/contract': ['/contract.ts']
		}
	};
	const game = '/game.ts';
	const generated = '/setup/setup.generated.ts';
	const read = (name: string) =>
		name === game ? source : name === generated ? setup : files.get(name);
	const host: ts.CompilerHost = {
		getCurrentDirectory: () => '/',
		getDefaultLibFileName: () => '/lib.es2022.d.ts',
		getCanonicalFileName: (name) => name,
		useCaseSensitiveFileNames: () => true,
		getNewLine: () => '\n',
		writeFile: () => {},
		fileExists: (name) => read(name) !== undefined,
		readFile: read,
		getSourceFile(name, version) {
			const text = read(name);
			if (text === undefined) return;
			if (!files.has(name)) return ts.createSourceFile(name, text, version);
			if (!parsed.has(name)) parsed.set(name, ts.createSourceFile(name, text, version));
			return parsed.get(name);
		}
	};
	const program = ts.createProgram([game], options, host);
	return ts
		.getPreEmitDiagnostics(program, program.getSourceFile(game))
		.map(({ file, start, code, messageText }) => {
			const position = file?.getLineAndCharacterOfPosition(start ?? 0);
			const location = position ? `${position.line + 1}:${position.character + 1}: ` : '';
			return `${location}TS${code}: ${ts.flattenDiagnosticMessageText(messageText, '\n')}`;
		});
}
