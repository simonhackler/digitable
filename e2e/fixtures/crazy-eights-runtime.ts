import { createRuntime } from '../../packages/rules-runtime/src';
import { compileTable } from '../../packages/table/src/setup';
import { game } from '../../projects/crazy-eights/game';
import { table } from '../../projects/crazy-eights/setup/setup.generated';

// The same standalone bundle runs in Bun and in a new Deno process on each side
// of the restart. Only the checkpoint can carry game state to the next process.
const input = globalThis.Deno ? Deno.stdin.readable : Bun.stdin.stream();
const { checkpoint, cards, until } = await new Response(input).json();
const runtime = createRuntime(game);
let result = checkpoint
	? runtime.restore(checkpoint)
	: runtime.initialize({
			table: compileTable(structuredClone(table), [{ deckName: 'playing', cards }]),
			numPlayers: 3,
			seed: 'game2'
		});

for (;;) {
	const before = JSON.stringify(result);
	console.log(before);
	const { ctx, _stateID: revision } = result.checkpoint.state;
	if (ctx.gameover || revision >= until) break;
	const seat = ctx.currentPlayer;
	const action = result.seats[seat].actions[0];
	const submission = { seat, revision, action };
	for (const invalid of [
		{ ...submission, seat: String((Number(seat) + 1) % ctx.numPlayers) },
		{ ...submission, revision: revision - 1 },
		{ ...submission, action: { ...action, args: ['not offered'] } }
	]) {
		if (runtime.move(result.checkpoint, invalid)) throw new Error('Accepted an invalid move');
	}
	const next = runtime.move(result.checkpoint, submission);
	if (!next || JSON.stringify(result) !== before) throw new Error(`Failed at move ${revision}`);
	result = next;
}
