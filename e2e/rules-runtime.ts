import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { game as draft } from '../packages/game-server/src/rules/draft.mts';
import { createRuntime, type TableGame, type TableGameState } from '../packages/rules-runtime/src';
import { children, type TableState } from '../packages/table/src';
import { compileTable } from '../packages/table/src/setup';
import { game as western } from '../projects/western-cards/game';
import { table } from '../projects/western-cards/setup/setup.generated';
import { table as crazy } from '../projects/crazy-eights/setup/setup.generated';

// CI can hand these trusted, seeded expectations to the two service identities
// in the integration VM. No source from a live project enters this harness.
function fixture(name: string, setup: TableState, states: unknown[]) {
	const root = process.env.RULES_FIXTURES;
	if (root) writeFileSync(join(root, `${name}.json`), JSON.stringify({ setup, states }));
}

// Crazy Eights is an ordinary project, not a Bun workspace. Resolve its imports
// from the same pinned packages as the runtime.
const build = await Bun.build({
	entrypoints: ['e2e/fixtures/crazy-eights-runtime.ts', 'e2e/fixtures/western-runtime.ts'],
	naming: '[name].mjs',
	target: 'browser',
	define: { 'process.env.NODE_ENV': '"production"' },
	plugins: [
		{
			name: 'project-imports',
			setup(builder) {
				builder.onResolve(
					{ filter: /^(boardgame\.io\/core|@svg-table\/table(\/setup)?)$/ },
					({ path }) => ({
						path: Bun.resolveSync(path, resolve('packages/rules-runtime'))
					})
				);
			}
		}
	]
});
if (!build.success) throw new AggregateError(build.logs);

async function deck(project: string, name: string) {
	const csv = await Bun.file(`projects/${project}/components/${name}/data.csv`).text();
	const [header, ...rows] = csv.trim().split(/\r?\n/);
	const keys = header.split(',');
	return rows.map((row) => {
		const values = row.split(',');
		const fields = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
		return { id: fields.id, width: 63, height: 88, fields };
	});
}

const dir = mkdtempSync(join(tmpdir(), 'rules-runtime-'));
const deno = [process.argv[2] ?? 'deno', 'run', '--no-prompt', '--no-config'];
function run(command: string[], input: object, entry = 'crazy-eights-runtime.mjs') {
	const result = Bun.spawnSync([...command, join(dir, entry)], {
		stdin: Buffer.from(JSON.stringify(input)),
		maxBuffer: 16 * 1024 * 1024
	});
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim().split('\n');
}

function inspection<G extends TableGameState & { rows: string[]; finished: string[] }>(
	game: TableGame<G>,
	table: TableState
) {
	const runtime = createRuntime(game);
	let start = runtime.initialize({ table, numPlayers: 2, seed: 'inspection' });
	const states = [start];
	while (start.checkpoint.state.ctx.phase !== 'inspect') {
		const { ctx, _stateID: revision } = start.checkpoint.state;
		assert.ok(revision < 16, 'Failed to reach inspection');
		const seat = ctx.currentPlayer;
		const { move, args } = start.seats[seat].actions[0];
		// JSON object keys may arrive in a different order than the enumerator used.
		const [option] = args;
		assert.ok(option && typeof option === 'object');
		const action = { move, args: [Object.fromEntries(Object.entries(option).reverse())] };
		const forged = { ...action, ignoreStaleStateID: true };
		assert.equal(
			runtime.move(start.checkpoint, { seat, revision: revision - 1, action: forged }),
			null
		);
		const next = runtime.move(start.checkpoint, { seat, revision, action });
		assert.ok(next, `Rejected reordered ${move} arguments`);
		start = next;
		states.push(start);
	}

	const { G } = start.checkpoint.state;
	const rows = G.rows.map((row) =>
		children(G.table, row).flatMap((cell) => children(G.table, cell))
	);
	const bombs =
		game.name === western.name
			? rows.flat().filter((id) => G.table.nodes[id].card?.fields?.effect_zone === 'BOMB')
			: [];
	assert.equal(bombs.length, game.name === western.name ? 2 : 0);
	for (const order of [
		['0', '1'],
		['1', '0']
	]) {
		let result = start;
		for (const move of ['look', 'hide']) {
			// Capture both choices before either player acts.
			const revision = result.checkpoint.state._stateID;
			const [first, second] = order.map((seat) => {
				const choice = result.seats[seat].actions[0];
				assert.equal(choice.move, move);
				assert.equal(choice.ignoreStaleStateID, true);
				return { seat, revision, action: { move, args: choice.args } };
			});
			const one = runtime.move(result.checkpoint, first);
			assert.ok(one);
			const { checkpoint } = one;
			const before = structuredClone(one);
			const both = runtime.move(checkpoint, second);
			assert.ok(
				both,
				`${game.name}: seat ${second.seat} could not ${move} at revision ${revision}`
			);
			assert.equal(both.checkpoint.state._stateID, revision + 2);
			assert.deepEqual(
				JSON.parse(run(deno, { checkpoint, submission: second }, 'western-runtime.mjs')[0]),
				both
			);
			assert.deepEqual(JSON.parse(run(deno, { checkpoint }, 'western-runtime.mjs')[0]), one);
			assert.equal(runtime.move(checkpoint, first), null);
			for (const invalid of [-1, 0.5, revision + 2, Number.MAX_SAFE_INTEGER + 1]) {
				assert.equal(runtime.move(checkpoint, { ...second, revision: invalid }), null);
			}
			assert.deepEqual(one, before);
			for (const seat of order) {
				const visible = new Set([...bombs, ...rows[Number(seat)]]);
				const looking = move === 'look' ? seat === first.seat : seat === second.seat;
				assert.deepEqual(
					new Set(one.seats[seat].policy.faceUp),
					looking ? visible : new Set(bombs)
				);
				if (move === 'look') assert.deepEqual(new Set(both.seats[seat].policy.faceUp), visible);
			}
			result = both;
			if (order[0] === '0') states.push(one, both);
		}
		assert.deepEqual(result.checkpoint.state.G.finished, order);
		assert.notEqual(result.checkpoint.state.ctx.phase, 'inspect');
	}
	fixture(game.name!, table, states);
	console.log(`${game.name}: simultaneous inspection matched across Bun and Deno.`);
}

try {
	for (const output of build.outputs) await Bun.write(join(dir, output.path), output);
	const setup = compileTable(structuredClone(table), [
		{ deckName: 'western', cards: await deck('western-cards', 'western') }
	]);
	inspection(western, setup);
	inspection(draft, setup);
	const cards = await deck('crazy-eights', 'playing');
	const reference = run(['bun'], { cards, until: 200 });
	fixture(
		'crazy-eights',
		compileTable(structuredClone(crazy), [{ deckName: 'playing', cards }]),
		reference.map((line) => JSON.parse(line))
	);
	const first = run(deno, { cards, until: 50 });
	const { checkpoint } = JSON.parse(first.at(-1)!);
	assert.equal(checkpoint.state._stateID, 50);
	const resumed = run(deno, { checkpoint, until: 200 });
	assert.equal(JSON.parse(resumed.at(-1)!).checkpoint.state.ctx.gameover.winner, '0');
	assert.equal(first.length + resumed.length - 1, reference.length);
	// Compare every private policy, offer and plugin state, including the stock
	// reshuffle after the restart. The first restored frame must match as well.
	first.forEach((frame, i) => assert.equal(frame, reference[i], `initial revision ${i}`));
	resumed.forEach((frame, i) =>
		assert.equal(frame, reference[50 + i], `restored revision ${50 + i}`)
	);
	console.log(`Crazy Eights: ${reference.length - 1} moves matched across Bun and Deno.`);
} finally {
	rmSync(dir, { recursive: true });
}
