import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Crazy Eights is an ordinary project, not a Bun workspace. Resolve its imports
// from the same pinned packages as the runtime.
const build = await Bun.build({
	entrypoints: ['e2e/fixtures/crazy-eights-runtime.ts'],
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
const csv = await Bun.file('projects/crazy-eights/components/playing/data.csv').text();
const cards = csv
	.trim()
	.split(/\r?\n/)
	.slice(1)
	.map((row) => {
		const [id, rank, symbol, suit] = row.split(',');
		return { id, width: 63, height: 88, fields: { id, rank, symbol, suit } };
	});

const dir = mkdtempSync(join(tmpdir(), 'crazy-eights-'));
const entry = join(dir, 'game.mjs');
function run(command: string[], input: object) {
	const result = Bun.spawnSync([...command, entry], {
		stdin: Buffer.from(JSON.stringify(input)),
		maxBuffer: 16 * 1024 * 1024
	});
	assert.equal(result.exitCode, 0, result.stderr.toString());
	return result.stdout.toString().trim().split('\n');
}

try {
	await Bun.write(entry, build.outputs[0]);
	const deno = [process.argv[2] ?? 'deno', 'run', '--no-prompt', '--no-config'];
	const reference = run(['bun'], { cards, until: 200 });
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
