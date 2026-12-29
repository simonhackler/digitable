import { createRuntime } from '../../packages/rules-runtime/src';
import { game as draft } from '../../packages/game-server/src/rules/draft.mts';
import { game as western } from '../../projects/western-cards/game';

// Each invocation starts cold, with no initialization or replay.
const { checkpoint, submission } = await new Response(Deno.stdin.readable).json();
const runtime = checkpoint.game === draft.name ? createRuntime(draft) : createRuntime(western);
console.log(
	JSON.stringify(submission ? runtime.move(checkpoint, submission) : runtime.restore(checkpoint))
);
