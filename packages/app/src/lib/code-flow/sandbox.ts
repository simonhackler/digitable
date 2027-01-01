import ts from 'typescript';
import { z } from 'zod';
import { defineErrors, extractErrorMessage } from 'wellcrafted/error';
import { tryAsync } from 'wellcrafted/result';
import type { LegalAction } from 'boardgame.io';
import type { ProjectSession } from '$lib/collaboration';
import prelude from 'virtual:code-runtime';
import type { PreviewTable } from './preview-table';
import type { RulesSetup } from '@svg-table/table/rules';

const input = z.object({
	type: z.enum(['component', 'string', 'integer', 'number', 'boolean', 'select']),
	label: z.string().optional(),
	source: z.string().optional(),
	min: z.number().optional(),
	max: z.number().optional(),
	options: z.array(z.string()).optional()
});
const snapshot = z.object({
	seat: z.string(),
	minPlayers: z.number().int().positive(),
	maxPlayers: z.number().int().positive(),
	numPlayers: z.number().int().positive(),
	active: z.array(z.string()),
	rejected: z.boolean(),
	turn: z.number(),
	phase: z.string().nullish(),
	stage: z.string().nullish(),
	view: z.string(),
	result: z.string().optional(),
	choices: z.array(
		z.object({
			name: z.string(),
			label: z.string(),
			inputs: z.array(z.tuple([z.string(), input])),
			options: z
				.array(z.object({ id: z.number().int().nonnegative(), label: z.string() }))
				.nullable()
		})
	)
});
export type Snapshot = z.infer<typeof snapshot>;
export type Command = LegalAction | { seat: string } | { id: number };

const PreviewError = defineErrors({
	PreparationFailed: ({ cause }: { cause: unknown }) => ({
		message: `Could not start the playtest: ${extractErrorMessage(cause)}`,
		cause
	})
});

export function compile(source: string) {
	const bare = source.trimStart().startsWith('{') && source.trimEnd().endsWith('}');
	const output = ts.transpileModule(bare ? `export default ${source}` : source, {
		fileName: 'game.ts',
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
		reportDiagnostics: true
	});
	const error = output.diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error);
	if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
	return output.outputText;
}

export async function prepare(source: string, session: ProjectSession, gameName: string) {
	return await tryAsync({
		try: async () => {
			const code = compile(source);
			// Inspect emitted requires so erased type imports don't force a table load.
			const imports = ts.preProcessFile(code, true, true).importedFiles;
			if (!imports.some((file) => file.fileName === './setup/setup.generated'))
				return { code, preview: undefined };
			const { previewTable } = await import('./preview-table');
			return { code, preview: await previewTable(session, gameName) };
		},
		catch: (cause) => PreviewError.PreparationFailed({ cause })
	});
}

// Only this fixed relay has a DOM. Game source never becomes iframe markup.
// The blob worker inherits the sandbox's network restrictions and opaque origin.
const relay = `<meta http-equiv="Content-Security-Policy"
 content="default-src 'none'; script-src 'unsafe-inline'; worker-src blob:; connect-src 'none'">
<script>
addEventListener('message', ({data, ports: [port]}) => {
	const url = URL.createObjectURL(new Blob([data.code], {type:'text/javascript'}));
	const worker = new Worker(url);
	URL.revokeObjectURL(url);
	worker.onmessage = e => port.postMessage(e.data);
	worker.onerror = e => {
		e.preventDefault();
		port.postMessage({error: e.message || 'Game failed to start.'});
	};
	port.onmessage = e => worker.postMessage(e.data);
	worker.postMessage(data.options);
}, {once:true});
</script>`;

export function play(
	{ code, preview }: { code: string; preview?: PreviewTable },
	receive: (value: Snapshot) => void,
	fail: (message: string) => void,
	playerCount?: number
) {
	return worker(
		{ code, preview, playerCount },
		(data) => {
			const parsed = snapshot.safeParse(data);
			if (!parsed.success) return false;
			receive(parsed.data);
			return true;
		},
		fail
	);
}

export function worker(
	{
		code,
		...options
	}: { code: string; preview?: PreviewTable; physical?: RulesSetup; playerCount?: number },
	receive: (data: unknown) => boolean | 'ignore',
	fail: (message: string) => void
) {
	const frame = document.createElement('iframe');
	const { port1, port2 } = new MessageChannel();
	let timer: ReturnType<typeof setTimeout>;
	function stop() {
		clearTimeout(timer);
		port1.close();
		frame.remove();
	}
	function watch() {
		timer = setTimeout(() => {
			stop();
			fail('The game stopped responding.');
		}, 5000);
	}
	port1.onmessage = ({ data }) => {
		const result = receive(data);
		// An unrelated receipt must not cancel the current command's watchdog.
		if (result === 'ignore') return;
		clearTimeout(timer);
		if (result) return;
		stop();
		fail(typeof data?.error === 'string' ? data.error : 'Invalid playtest response.');
	};
	frame.hidden = true;
	frame.title = 'Isolated game worker';
	frame.sandbox.add('allow-scripts');
	frame.srcdoc = relay;
	frame.onload = () => {
		frame.contentWindow?.postMessage(
			{
				code: `${prelude}\nself.onmessage = ({data}) => CodeFlow.run(function(exports,require){\n${code}\n}, data);`,
				options
			},
			'*',
			[port2]
		);
	};
	watch();
	document.body.append(frame);
	return {
		stop,
		send(command: unknown) {
			watch();
			port1.postMessage(command);
		}
	};
}
