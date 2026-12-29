import type { TableNode, TableState } from '@svg-table/table';
import type { RulesSetup } from '@svg-table/table/rules';
import { bytes, check, sameJson } from './json';
import { id, ids, integer, record, shape } from './schema';

const maxNodes = 4096;
const seatBudget = 8 * 1024 * 1024;
const revisionBudget = 32 * 1024 * 1024;

function geometry(value: unknown, min = -100_000) {
	check(typeof value === 'number' && value >= min && value <= 100_000);
}

function validateNode(value: unknown, key: string, seats: Set<string>): asserts value is TableNode {
	shape(
		value,
		['id', 'x', 'y'],
		[
			'width',
			'height',
			'rotation',
			'locked',
			'visible',
			'faceUp',
			'owner',
			'deckName',
			'card',
			'container',
			'stack',
			'hand',
			'slot'
		]
	);
	id(key);
	check(value.id === key);
	geometry(value.x);
	geometry(value.y);
	if (value.width !== undefined) geometry(value.width, 0);
	if (value.height !== undefined) geometry(value.height, 0);
	if (value.rotation !== undefined) geometry(value.rotation);
	for (const flag of [value.locked, value.visible, value.faceUp])
		check(flag === undefined || typeof flag === 'boolean');
	if (value.owner !== undefined && value.owner !== '') {
		id(value.owner);
		check(seats.has(value.owner));
	}
	if (value.deckName !== undefined) id(value.deckName);
	const { card, container, stack, hand, slot } = value;
	if (card !== undefined) {
		check(
			container === undefined && stack === undefined && hand === undefined && slot === undefined
		);
		shape(card, ['definitionId'], ['fields']);
		id(card.definitionId);
		if (card.fields !== undefined) {
			record(card.fields);
			for (const field of Object.values(card.fields)) check(typeof field === 'string');
		}
		return;
	}
	shape(container, ['children'], ['capacity']);
	ids(container.children, maxNodes);
	if (container.capacity !== undefined) {
		integer(container.capacity, 0, maxNodes);
		check(!container.capacity || container.children.length <= container.capacity);
	}
	if (stack !== undefined) {
		check(hand === undefined && slot === undefined);
		shape(stack, ['persistent']);
		check(typeof stack.persistent === 'boolean');
	}
	if (hand !== undefined) {
		check(slot === undefined);
		shape(hand, ['owner']);
		id(hand.owner);
		check(seats.has(hand.owner));
	}
	if (slot !== undefined) {
		shape(slot, ['mode'], ['acceptedDeckNames', 'acceptedCardIds']);
		check(slot.mode === 'free' || slot.mode === 'grid' || slot.mode === 'horizontal-flex');
		if (slot.acceptedDeckNames !== undefined) ids(slot.acceptedDeckNames);
		if (slot.acceptedCardIds !== undefined) ids(slot.acceptedCardIds);
	}
}

// Match the projection's aliases: a pile has anonymous backs, private hands
// have a single owner, and detached spent cards have no projection at all.
export function validateTable(
	value: unknown,
	setup: RulesSetup,
	seats: Set<string>,
	previous?: TableState
) {
	shape(value, ['nodes', 'rootId'], ['bindings']);
	record(value.nodes);
	id(value.rootId);
	check(value.rootId === setup.table.rootId);
	check(
		value.bindings === undefined
			? setup.table.bindings === undefined
			: sameJson(value.bindings, setup.table.bindings)
	);
	const entries = Object.entries(value.nodes);
	check(entries.length <= maxNodes);
	for (const [key, node] of entries) validateNode(node, key, seats);
	const nodes = value.nodes as TableState['nodes'];
	const root = nodes[value.rootId];
	check(root?.container && !root.stack && !root.hand && !root.slot);
	if (value.bindings !== undefined) {
		record(value.bindings);
		for (const [name, key] of Object.entries(value.bindings)) {
			check(/^[a-zA-Z_$][a-zA-Z0-9_$]{0,127}$/.test(name));
			id(key);
			check(Object.hasOwn(nodes, key));
		}
	}

	const samples = new Map<string | undefined, string>();
	for (const node of Object.values(setup.table.nodes)) {
		if (!node.stack || !node.container?.children.length) continue;
		const sample = setup.table.nodes[node.container.children[0]].card?.definitionId;
		if (sample) samples.set(node.deckName, sample);
	}
	const sizes = new Map<string, { front: number; back: string }>();
	const images = new Map<string, number>();
	let uniqueBytes = 0;
	function image(url: string) {
		check(typeof url === 'string' && url.length && url.length <= seatBudget);
		const cached = images.get(url);
		if (cached !== undefined) return cached;
		const size = bytes(url);
		uniqueBytes += size;
		check(uniqueBytes <= revisionBudget);
		images.set(url, size);
		return size;
	}
	function artwork(definition: string | undefined) {
		check(definition && Object.hasOwn(setup.art, definition));
		const cached = sizes.get(definition);
		if (cached) return cached;
		const { front, back, width, height } = setup.art[definition];
		geometry(width, 0);
		geometry(height, 0);
		check(width > 0 && height > 0);
		const size = { front: image(front), back };
		image(back);
		sizes.set(definition, size);
		return size;
	}

	const parents = new Map<string, TableNode>();
	for (const node of Object.values(nodes)) {
		const pinned = setup.table.nodes[node.id];
		if (pinned) {
			check(
				!!pinned.card === !!node.card &&
					!!pinned.hand === !!node.hand &&
					!!pinned.stack === !!node.stack &&
					pinned.slot?.mode === node.slot?.mode
			);
			check(pinned.card?.definitionId === node.card?.definitionId);
			if (node.stack) check(node.deckName === pinned.deckName);
		}
		const prior = previous?.nodes[node.id];
		if (prior) check(prior.card?.definitionId === node.card?.definitionId);
		if (node.card) artwork(node.card.definitionId);
		for (const child of node.container?.children ?? []) {
			check(Object.hasOwn(nodes, child) && child !== root.id && !parents.has(child));
			if (node.hand || node.stack) check(nodes[child].card);
			if (nodes[child].hand) check(node === root);
			parents.set(child, node);
		}
	}

	// With unique parents every disconnected cycle stays unvisited. Only
	// parentless cards may be detached. Bound downstream renderer depth.
	const pending = [{ node: root, depth: 1 }];
	const cards = new Map<string, string | undefined>();
	const targets = new Set<string>();
	const piles = new Set<string>();
	let expanded = 0;
	let visited = 0;
	while (pending.length) {
		const { node, depth } = pending.pop()!;
		check(depth <= 64);
		visited++;
		const parent = parents.get(node.id);
		if (node.card) {
			if (!parent?.stack && (parent?.hand || node.visible !== false)) {
				cards.set(node.id, parent?.hand?.owner);
				expanded += artwork(node.card.definitionId).front;
				check(expanded <= revisionBudget);
			}
			continue;
		}
		const children = node.container!.children;
		for (const key of children) pending.push({ node: nodes[key], depth: depth + 1 });
		if (node.stack) {
			if (!children.length) continue;
			piles.add(artwork(samples.get(node.deckName)).back);
		}
		if (node.hand || node.visible === false) continue;
		if (node !== root || !root.locked || root.width !== undefined || root.height !== undefined)
			targets.add(node.id);
	}
	for (const node of Object.values(nodes)) if (node.card && !parents.has(node.id)) visited++;
	check(visited === entries.length);

	// Charge a face for each exposed instance but each shared back only once
	// per seat. The room also checks the actual encoded snapshots before commit.
	let total = 0;
	function budget(seat: string, reveals: Set<string>, hidden: Set<string>, choiceBytes: number) {
		let size = choiceBytes;
		const backs = new Set(piles);
		for (const [key, owner] of cards) {
			if (owner !== undefined && owner !== seat) continue;
			const node = nodes[key];
			const art = artwork(node.card!.definitionId);
			backs.add(art.back);
			if (!hidden.has(key) && (owner === seat || reveals.has(key) || node.faceUp))
				size += art.front;
		}
		for (const back of backs) size += images.get(back)!;
		total += size;
		check(size <= seatBudget && total <= revisionBudget);
	}
	return { cards, targets, budget };
}
