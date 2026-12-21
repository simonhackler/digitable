import { randomUUID } from 'node:crypto';
import type { LegalAction, State } from 'boardgame.io';
import { getAvailableMoves, getLegalActions } from 'boardgame.io/core';
import { CreateGameReducer, InitializeGame } from 'boardgame.io/internal';
import type { PlayAction, TableNode, TableState } from '@svg-table/table';
import type { CardArt, RulesChoice, RulesSetup, RulesView } from '@svg-table/table/rules';

import type { TableGame, TableGameState } from './contract';

function isPlay(value: unknown): value is PlayAction {
	return (
		typeof value === 'object' &&
		value !== null &&
		'type' in value &&
		value.type === 'play' &&
		'cardId' in value &&
		typeof value.cardId === 'string' &&
		'targetNodeId' in value &&
		typeof value.targetNodeId === 'string'
	);
}

function project(
	source: TableState,
	setup: RulesSetup,
	seat: string,
	revealed: Set<string>,
	aliases: Map<string, string>
) {
	const table: TableState = { rootId: source.rootId, nodes: Object.create(null) };
	const art: RulesView['art'] = {};
	const images = new Map<string, number>();
	const cards = new Map<string, string>();

	function image(url: string) {
		const index = images.get(url) ?? images.size;
		images.set(url, index);
		return index;
	}

	function artwork({ width, height, back, front }: Required<CardArt>, faceUp: boolean) {
		return { width, height, back: image(back), ...(faceUp && { front: image(front) }) };
	}

	function alias(key: string) {
		const id = aliases.get(key) ?? randomUUID();
		aliases.set(key, id);
		return id;
	}

	// Traverse from the root, so omitted hands cannot leave orphan card nodes or art.
	function visit(id: string, cell?: string): string[] {
		const node = source.nodes[id];
		if (node.hand && node.hand.owner !== seat) return [];
		const { x, y, width, height, rotation, visible, locked } = node;
		const placement = { x, y, width, height, rotation, visible, locked };
		if (node.card) {
			const faceUp = visible !== false && (revealed.has(id) || node.faceUp === true);
			// A private insertion must not disclose which back is new. Track
			// opponents' backs by cell, but revealed faces by card so a later
			// reveal after a swap cannot reuse the previous card's texture.
			const other = node.owner && node.owner !== seat;
			// A later blind swap into my row must not reconnect this card to
			// a face I was offered during the private draft.
			if (other) aliases.delete(`card:${id}`);
			const identity = other ? `other:${id}` : `card:${id}`;
			const key = alias(other && cell && !faceUp ? `cell:${cell}` : identity);
			cards.set(id, key);
			table.nodes[key] = { ...placement, id: key, card: {}, faceUp };
			art[key] = artwork(setup.art[node.card.definitionId], faceUp);
			return [key];
		}
		const projected: TableNode = {
			...placement,
			id,
			faceUp: node.faceUp,
			hand: node.hand && { ...node.hand },
			slot: node.slot && { mode: node.slot.mode },
			stack: node.stack && { ...node.stack },
			container: node.container && { capacity: node.container.capacity, children: [] }
		};
		table.nodes[id] = projected;
		if (!node.container) return [id];
		if (!node.stack) {
			const cell = node.slot && node.container.capacity === 1 ? id : undefined;
			projected.container.children = node.container.children.flatMap((child) => visit(child, cell));
			return [id];
		}
		// Slots in a hidden pile have identities, actual cards do not. Use the
		// authored back even when the shuffled order or the discard pile changes.
		projected.faceUp = false;
		if (!node.container.children.length) return [id];
		const deck = Object.values(setup.table.nodes).find(
			(n) => n.stack && n.deckName === node.deckName && n.container?.children.length
		);
		if (!deck) throw new Error('Missing authored pile back');
		const sample = deck.container.children[0];
		const cover = artwork(setup.art[setup.table.nodes[sample].card.definitionId], false);
		projected.container.children = node.container.children.map((_, index) => {
			const key = alias(`pile:${id}:${index}`);
			table.nodes[key] = {
				id: key,
				x: 0,
				y: 0,
				width: cover.width,
				height: cover.height,
				faceUp: false,
				card: {}
			};
			art[key] = cover;
			return key;
		});
		return [id];
	}
	visit(source.rootId);
	return { table, art, cards, images: [...images.keys()] };
}

export function register<G extends TableGameState>(game: TableGame<G>) {
	return (setup: RulesSetup, numPlayers: number) => {
		if (
			!Number.isInteger(numPlayers) ||
			numPlayers < (game.minPlayers ?? 1) ||
			numPlayers > (game.maxPlayers ?? Infinity)
		)
			throw new Error('Invalid player count');
		const reducer = CreateGameReducer({ game, isClient: false });
		let state: State<G> = InitializeGame({
			game,
			numPlayers,
			setupData: structuredClone(setup.table)
		});
		const aliases = new Map(state.ctx.playOrder.map((seat) => [seat, new Map<string, string>()]));
		const offers = new Map<string, Map<string, LegalAction>>();

		function view(seat: string): RulesView {
			const ids = aliases.get(seat);
			if (!ids) throw new Error('Invalid seat');
			const { G, ctx } = state;
			const { status, faceUp } = game.playerView({ G, ctx, playerID: seat });
			const { table, art, cards, images } = project(G.table, setup, seat, new Set(faceUp), ids);
			let actions = offers.get(seat);
			if (!actions) {
				actions = new Map();
				for (const action of getLegalActions(game, G, ctx, seat)) actions.set(randomUUID(), action);
				offers.set(seat, actions);
			}
			const moves = getAvailableMoves(game, ctx, seat);
			const choices = Array.from(actions, ([id, { move, args }]): RulesChoice => {
				const config = moves[move];
				const label = typeof config === 'object' && config.metadata?.label;
				if (!args.length && label) return { id, type: 'button', label };
				const option = args[0];
				if (
					args.length === 1 &&
					option &&
					typeof option === 'object' &&
					'type' in option &&
					option.type === 'select' &&
					'label' in option &&
					typeof option.label === 'string' &&
					'cardIds' in option &&
					Array.isArray(option.cardIds)
				) {
					const cardIds = option.cardIds.map((key: string) => {
						const card = cards.get(key);
						if (!card) throw new Error(`Unknown selection for ${move}`);
						return card;
					});
					return {
						id,
						type: 'button',
						label: label ? `${label} · ${option.label}` : option.label,
						cardIds
					};
				}
				if (args.length === 1 && isPlay(args[0])) {
					const cardId = cards.get(args[0].cardId);
					const targetNodeId = args[0].targetNodeId;
					if (cardId && table.nodes[targetNodeId])
						return { id, type: 'play', cardId, targetNodeId };
				}
				throw new Error(`Unsupported legal action: ${move}`);
			});
			return { revision: state._stateID, seat, table, art, images, choices, status };
		}

		function submit(seat: string, request: unknown): boolean {
			if (
				!request ||
				typeof request !== 'object' ||
				!('revision' in request) ||
				request.revision !== state._stateID ||
				!('id' in request) ||
				typeof request.id !== 'string' ||
				Object.keys(request).length !== 2
			)
				return false;
			const action = offers.get(seat)?.get(request.id);
			if (!action) return false;
			const next = reducer(state, {
				type: 'MAKE_MOVE',
				payload: { type: action.move, playerID: seat, args: action.args }
			});
			if (next.transients?.error || next._stateID !== state._stateID + 1) return false;
			state = next;
			offers.clear();
			return true;
		}
		return { view, submit };
	};
}
