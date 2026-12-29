import type { Execution } from '@digitable/rules-runtime';
import type { RulesSetup } from '@svg-table/table/rules';
import { validateState } from './engine';
import { bytes, check, frameBytes, maxTokens, measureJson, sameJson } from './json';
import { id, ids, integer, list, record, shape, text } from './schema';
import { validateTable } from './table';

export { parseJson, sameJson } from './json';

type Facts = {
	game: string;
	numPlayers: number;
	setup: RulesSetup;
	previous?: Execution;
	op: 'initialize' | 'move' | 'restore';
	seed?: string | number;
};

function validateSeats(
	execution: Execution,
	seats: Set<string>,
	table: ReturnType<typeof validateTable>
) {
	const { checkpoint } = execution;
	const { ctx, _stateID: revision } = checkpoint.state;
	shape(execution.seats, [...seats]);
	let largestBytes = 0;
	let largestTokens = 0;
	for (const seat of seats) {
		const description = execution.seats[seat];
		shape(description, ['policy', 'actions']);
		const { policy, actions } = description;
		shape(policy, ['status'], ['faceUp', 'hidden']);
		text(policy.status);
		function known(key: string) {
			check(table.cards.has(key));
			const owner = table.cards.get(key);
			check(owner === undefined || owner === seat);
		}
		for (const references of [policy.faceUp, policy.hidden]) {
			if (references === undefined) continue;
			ids(references);
			references.forEach(known);
		}
		const reveals = new Set(policy.faceUp);
		const hidden = new Set(policy.hidden);
		for (const key of hidden) check(!reveals.has(key));

		const active = ctx.activePlayers
			? Object.hasOwn(ctx.activePlayers, seat)
			: ctx.currentPlayer === seat;
		list(actions, ctx.gameover === undefined && active ? 256 : 0);
		let aliases = actions.length;
		for (const action of actions) {
			shape(action, ['move', 'args'], ['label', 'ignoreStaleStateID']);
			const { move, args, label, ignoreStaleStateID } = action;
			id(move);
			if (label !== undefined) text(label);
			if (ignoreStaleStateID !== undefined) check(typeof ignoreStaleStateID === 'boolean');
			list(args, 1);
			if (args.length) {
				const option = args[0];
				record(option);
				if (option.type === 'select') {
					shape(option, ['type', 'label', 'cardIds']);
					text(option.label);
					if (label) text(`${label} · ${option.label}`);
					ids(option.cardIds);
					option.cardIds.forEach(known);
					aliases += option.cardIds.length;
				} else {
					shape(option, ['type', 'cardId', 'targetNodeId']);
					check(option.type === 'play');
					id(option.cardId);
					known(option.cardId);
					id(option.targetNodeId);
					check(table.targets.has(option.targetNodeId));
					aliases++;
				}
			}
			const submission = measureJson({ revision, seat, action: { move, args } });
			largestBytes = Math.max(largestBytes, submission.size);
			largestTokens = Math.max(largestTokens, submission.tokens);
		}
		table.budget(
			seat,
			reveals,
			hidden,
			bytes(policy.status) + bytes(JSON.stringify(actions)) + aliases * 32
		);
	}

	// Account for the runner envelope, including its extra level of nesting.
	// Measure the checkpoint once, not once per offered action.
	if (!largestBytes) {
		measureJson({ v: 1, op: 'restore', input: { checkpoint } });
		return;
	}
	const base = measureJson({ v: 1, op: 'move', input: { checkpoint, submission: null } });
	check(base.size - 4 + largestBytes <= frameBytes && base.tokens - 1 + largestTokens <= maxTokens);
}

export function validateExecution(value: unknown, facts: Facts): Execution {
	const { op, game, numPlayers, setup, previous, seed } = facts;
	integer(numPlayers, 1, 20);
	check(op === 'initialize' || op === 'move' || op === 'restore');
	check(op === 'initialize' ? previous === undefined : previous !== undefined);
	measureJson(value);
	shape(value, ['checkpoint', 'seats']);
	const { checkpoint } = value;
	shape(checkpoint, ['version', 'game', 'state']);
	id(checkpoint.game);
	check(
		checkpoint.version === 1 && (game === checkpoint.game || (op === 'initialize' && game === ''))
	);
	if (previous) check(checkpoint.game === previous.checkpoint.game);
	const prior = previous?.checkpoint.state;
	const revision = prior ? prior._stateID + (op === 'move' ? 1 : 0) : 0;
	const seats = new Set(Array.from({ length: numPlayers }, (_, i) => String(i)));
	validateState(checkpoint.state, seats, revision, seed, prior);
	const table = validateTable(checkpoint.state.G.table, setup, seats, prior?.G.table);
	const execution = value as Execution;
	validateSeats(execution, seats, table);
	if (op === 'restore' && previous) {
		check(sameJson(execution, previous));
		return previous;
	}
	return execution;
}
