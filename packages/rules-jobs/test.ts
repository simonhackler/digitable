// Linux process-level smoke test. Run from the repository root after build:engine.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileTable } from '../table/src/setup';
import { createRuntime, type Execution } from '../rules-runtime/src';
import { game as western } from '../../projects/western-cards/game';
import { table as westernTable } from '../../projects/western-cards/setup/setup.generated';
import { table as crazyTable } from '../../projects/crazy-eights/setup/setup.generated';

function command(cmd: string[], stdin?: Buffer) {
	const result = Bun.spawnSync(cmd, { stdin, maxBuffer: 32 * 1024 * 1024 });
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim();
}

const paths = command([
	'nix',
	'build',
	'--no-link',
	'--print-out-paths',
	'--impure',
	'--expr',
	`let
		pkgs = (builtins.getFlake (toString ./infrastructure/nix)).inputs.nixpkgs.legacyPackages.x86_64-linux;
		jobs = import ./packages/rules-jobs { inherit pkgs; };
	in [ jobs.build jobs.run jobs.decode jobs.encode pkgs.bubblewrap ]`
]).split('\n');
const [build, run, decode, encode] = ['build', 'run', 'decode', 'encode'].map((name) =>
	paths.find((p) => p.endsWith(`-rules-${name}`))!
);
const bwrap = paths.find((p) => p.includes('-bubblewrap-'))!;
const roots = new Map(
	[build, run, decode, encode].map((job) => [
		job,
		command(['nix-store', '--query', '--requisites', job]).split('\n')
	])
);
const scratch = join(import.meta.dir, 'build');
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, 'test-'));
const game = join(dir, 'game.js');

// Expose exactly the job's runtime closure, /proc, /dev and (for play) the bundle.
// This exercises packaging and offline operation; production isolation is tested in the VM.
function job(path: string, stdin: Buffer, reject = false) {
	const result = Bun.spawnSync(
		[
			`${bwrap}/bin/bwrap`,
			'--unshare-all',
			'--die-with-parent',
			'--clearenv',
			...roots.get(path)!.flatMap((p) => ['--ro-bind', p, p]),
			'--proc',
			'/proc',
			'--dev',
			'/dev',
			...(path === run ? ['--ro-bind', game, '/game.js'] : []),
			'--remount-ro',
			'/',
			`${path}/bin/job`
		],
		{ stdin, maxBuffer: 17 * 1024 * 1024, timeout: 30_000 }
	);
	assert.equal(result.exitCode, reject ? 1 : 0, `${path}: ${result.stderr}`);
	if (reject) assert.equal(result.stdout.length, 0);
	return result.stdout;
}

function frame(text: string, data = Buffer.alloc(0)) {
	const size = Buffer.alloc(4);
	size.writeUInt32BE(Buffer.byteLength(text));
	return Buffer.concat([size, Buffer.from(text), data]);
}

function sources(source: string, setup: string, path = 'game.ts') {
	const files = [
		{ path, bytes: Buffer.byteLength(source) },
		{ path: 'setup/setup.generated.ts', bytes: Buffer.byteLength(setup) }
	];
	return frame(JSON.stringify({ files }), Buffer.from(source + setup));
}

function call(op: string, input: object): Execution {
	const bytes = job(run, frame(JSON.stringify({ v: 1, op, input })));
	assert.equal(bytes.readUInt32BE(), bytes.length - 4);
	return JSON.parse(bytes.toString('utf8', 4));
}

async function deck(project: string, deckName: string) {
	const text = await Bun.file(`projects/${project}/components/${deckName}/data.csv`).text();
	const [header, ...rows] = text.trim().split(/\r?\n/);
	const cards = rows.map((row) => {
		const values = row.split(',');
		const fields = Object.fromEntries(header.split(',').map((key, index) => [key, values[index]]));
		return { id: fields.id, width: 63, height: 88, fields };
	});
	return { deckName, cards };
}

try {
	const dims = '{"width":2,"height":1}';
	const rgba = Buffer.from([255, 0, 0, 255, 255, 0, 0, 79]);
	const image = job(encode, frame(dims, rgba));
	assert.equal(image.toString('ascii', 8, 12), 'WEBP');
	const pixels = job(decode, frame(dims, image));
	assert.equal(pixels.length, 8);
	assert.equal(pixels[3], 255);
	assert.equal(pixels[7], 79);
	assert.ok(pixels[0] > 240 && pixels[1] < 15);
	job(encode, frame(dims, rgba.subarray(1)), true);
	job(encode, frame(dims, Buffer.concat([rgba, rgba])), true);
	job(decode, frame('{"width":1,"height":1}', image), true);
	job(decode, frame('{"width":2,"width":2,"height":1}', image), true);
	job(decode, frame('{"width":2049,"height":1}', image), true);
	job(decode, frame(dims, Buffer.concat([image, image])), true);
	job(decode, frame(dims, image.subarray(0, -1)), true);
	const animated = Buffer.from(image);
	assert.equal(animated.toString('ascii', 12, 16), 'VP8X');
	animated[20] |= 2;
	job(decode, frame(dims, animated), true);
	console.log('Static WebP → RGBA → WebP, dimensions and malformed frames passed.');

	const source = await Bun.file('projects/crazy-eights/game.ts').text();
	const setup = await Bun.file('projects/crazy-eights/setup/setup.generated.ts').text();
	const input = sources(source, setup);
	const bundle = job(build, input);
	assert.deepEqual(job(build, input), bundle);
	job(build, sources(source, setup, '../game.ts'), true);
	job(build, sources(source, setup, 'setup/setup.generated.ts'), true);
	job(build, sources(' '.repeat(2 ** 21), setup), true);
	job(build, input.subarray(0, -1), true);
	job(build, Buffer.concat([input, Buffer.from('!')]), true);
	for (const bad of [
		'import "node:fs";',
		'import type { X } from "arbitrary";',
		'export * from "https://example.org/a";',
		'void import("./setup/setup.generated");',
		'const n: number = "string";',
		'import { createRuntime } from "@digitable/rules-runtime";'
	])
		job(build, sources(source + '\n' + bad, setup), true);
	job(build, sources(source, setup + '\nimport "node:fs";'), true);
	const invalidUtf8 = Buffer.from(input);
	invalidUtf8[invalidUtf8.length - 1] = 0xff;
	job(build, invalidUtf8, true);

	// Exercise the actual Deno flags independently of import policy. A malformed
	// frame must fail even when the module would unconditionally return success.
	writeFileSync(
		game,
		`
		const names = ['read', 'write', 'env', 'net', 'run', 'sys', 'ffi', 'import'];
		for (const name of names) {
			if (Deno.permissions.querySync({ name }).state !== 'denied') throw Error(name);
		}
		export default { restore: () => ({ denied: names.length }) };
	`
	);
	const restore = '{"v":1,"op":"restore","input":{"checkpoint":{}}}';
	assert.deepEqual(call('restore', { checkpoint: {} }), { denied: 8 });
	job(run, frame(restore + 'x'), true);
	job(run, frame(restore, Buffer.from('x')), true);
	job(run, frame(restore).subarray(0, -1), true);
	job(run, frame(restore.replace('"v":1', '"v":1,"\\u0076":1')), true);
	job(run, frame(restore.replace('"v":1', '"v":1,"id":1')), true);
	job(run, frame(restore.replace('"v":1', '"v":2')), true);
	job(run, frame(restore.replace('{}', '{"a":' + '['.repeat(65) + ']'.repeat(65) + '}')), true);
	job(run, Buffer.from([0xff, 0xff, 0xff, 0xff]), true);
	writeFileSync(game, bundle);
	console.log('Reproducible offline build and rejected inputs passed.');

	// Use the original uninterrupted Bun scenario as the oracle, including reshuffle.
	const playing = await deck('crazy-eights', 'playing');
	const reference = await Bun.build({
		entrypoints: ['e2e/fixtures/crazy-eights-runtime.ts'],
		target: 'browser',
		outdir: dir,
		define: { 'process.env.NODE_ENV': '"production"' },
		plugins: [
			{
				name: 'reference',
				setup(builder) {
					builder.onResolve(
						{ filter: /^(boardgame\.io\/core|@svg-table\/table(\/setup)?)$/ },
						({ path }) => ({ path: Bun.resolveSync(path, resolve('packages/rules-runtime')) })
					);
				}
			}
		]
	});
	assert.ok(reference.success);
	const states = command(
		['bun', reference.outputs[0].path],
		Buffer.from(
			JSON.stringify({
				cards: playing.cards,
				until: 200
			})
		)
	)
		.split('\n')
		.map((text) => JSON.parse(text));
	let state = call('initialize', {
		table: compileTable(structuredClone(crazyTable), [playing]),
		numPlayers: 3,
		seed: 'game2'
	});
	assert.deepEqual(state, states[0]);
	for (const expected of states.slice(1)) {
		const { checkpoint } = state;
		const { ctx, _stateID: revision } = checkpoint.state;
		if (revision === 50) assert.deepEqual(call('restore', { checkpoint }), state);
		const seat = ctx.currentPlayer;
		const { move, args } = state.seats[seat].actions[0];
		const submission = { seat, revision, action: { move, args } };
		if (!revision)
			assert.equal(call('move', { checkpoint, submission: { ...submission, revision: 1 } }), null);
		state = call('move', { checkpoint, submission });
		assert.deepEqual(state, expected);
	}
	assert.equal(state.checkpoint.state.ctx.gameover.winner, '0');
	console.log(`Crazy Eights: ${states.length} executions matched Bun.`);

	const westernSource = await Bun.file('projects/western-cards/game.ts').text();
	const bindings = await Bun.file('projects/western-cards/setup/setup.generated.ts').text();
	const start = {
		table: compileTable(structuredClone(westernTable), [await deck('western-cards', 'western')]),
		numPlayers: 2,
		seed: 'inspection'
	};
	const draft = Bun.file('packages/game-server/src/rules/draft.mts');
	if (await draft.exists()) {
		const legacy = (await draft.text()).replace(
			'@digitable/western-cards/setup',
			'./setup/setup.generated'
		);
		writeFileSync(game, job(build, sources(legacy, bindings)));
		assert.equal(call('initialize', start).checkpoint.game, 'western-draft');
	}
	writeFileSync(game, job(build, sources(westernSource, bindings)));
	const runtime = createRuntime(western);
	let local = runtime.initialize(start);
	assert.deepEqual(call('initialize', start), local);
	function act(seat: string, revision = local.checkpoint.state._stateID) {
		const { move, args } = local.seats[seat].actions[0];
		const submission = { seat, revision, action: { move, args } };
		const { checkpoint } = local;
		const next = runtime.move(checkpoint, submission);
		assert.ok(next);
		assert.deepEqual(call('move', { checkpoint, submission }), next);
		local = next;
	}
	while (local.checkpoint.state.ctx.phase !== 'inspect') {
		assert.ok(local.checkpoint.state._stateID < 16);
		act(local.checkpoint.state.ctx.currentPlayer);
	}
	for (const move of ['look', 'hide']) {
		const revision = local.checkpoint.state._stateID;
		assert.equal(local.seats['0'].actions[0].move, move);
		act('0', revision);
		act('1', revision);
	}
	assert.notEqual(local.checkpoint.state.ctx.phase, 'inspect');
	assert.deepEqual(call('restore', { checkpoint: local.checkpoint }), local);
	console.log('Western Cards: simultaneous inspection and restore matched Bun.');
} finally {
	rmSync(dir, { recursive: true, force: true });
}
