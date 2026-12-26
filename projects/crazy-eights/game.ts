import { INVALID_MOVE } from 'boardgame.io/core';
import {
	children,
	play,
	transfer,
	type PlayAction,
	type SelectAction,
	type TableState
} from '@svg-table/table';
import { draw, grid, shuffle, stack } from '@svg-table/table/setup';
import type { TableGame } from 'boardgame-server/src/rules/contract';
import { setup } from './setup/setup.generated';

type G = { table: TableState; target: string; suit: string; spent: string[]; passes: number };
const suits = ['Clubs', 'Diamonds', 'Hearts', 'Spades'];
const hand = (seat: string) => `hand:${seat}`;
const top = (G: G) => children(G.table, G.target)[0];
const face = (G: G, id: string) => G.table.nodes[id].card!.fields!;

function playable(G: G, seat: string): PlayAction[] {
	if (!G.suit) return [];
	return children(G.table, hand(seat))
		.filter((id) => {
			const { rank, suit } = face(G, id);
			return rank === '8' || suit === G.suit || rank === face(G, top(G)).rank;
		})
		.map((cardId) => ({ type: 'play', cardId, targetNodeId: G.target }));
}

export const game = {
	name: 'crazy-eights',
	minPlayers: 2,
	maxPlayers: 4,
	metadata: {
		label: 'Crazy Eights',
		rules: {
			setup: {
				text: 'Shuffle the stock. Deal five cards to each player and turn one card face up.'
			},
			playerView: { text: 'Show everyone the top card and the chosen suit. Keep hands private.' },
			endIf: {
				text: 'The first player to empty their hand wins. If everyone passes, the game is drawn.'
			}
		}
	},
	setup: ({ ctx, random }, table): G => {
		if (!table) throw new Error('Set up a stock and a discard space.');
		const target = grid(table, setup.discard).container.children[0];
		shuffle(table, setup.stock, random);
		for (const id of stack(table, setup.stock).container.children) {
			table.nodes[id].visible = true;
			table.nodes[id].faceUp = false;
		}
		for (const seat of ctx.playOrder) {
			const id = hand(seat);
			table.nodes[id] = { id, x: 0, y: 0, hand: { owner: seat }, container: { children: [] } };
			children(table, table.rootId).push(id);
			for (let i = 0; i < 5; i++) {
				if (!draw(table, setup.stock, id)) throw new Error('Not enough cards to deal.');
			}
		}
		if (!draw(table, setup.stock, target)) throw new Error('Cannot turn the first card.');
		const G: G = { table, target, suit: '', spent: [], passes: 0 };
		table.nodes[top(G)].faceUp = true;
		G.suit = face(G, top(G)).suit;
		return G;
	},
	playerView: ({ G, ctx, playerID }) => {
		if (ctx.gameover)
			return {
				status: ctx.gameover.draw ? 'Draw' : `Player ${Number(ctx.gameover.winner) + 1} wins`
			};
		if (playerID !== ctx.currentPlayer) return { status: 'Waiting for the other player' };
		return {
			status: G.suit
				? `Match ${G.suit} or ${face(G, top(G)).rank}, play an eight, or draw.`
				: 'Choose a suit'
		};
	},
	phases: {
		play: {
			start: true,
			moves: {
				discard: {
					metadata: {
						label: 'Play a card',
						rules: { move: { text: 'Match rank or suit. Eights are wild.' } }
					},
					enumerate: ({ G, playerID }): [PlayAction][] =>
						playable(G, playerID).map((action) => [action]),
					move: ({ G, playerID }, action: PlayAction) => {
						if (
							action.targetNodeId !== G.target ||
							!playable(G, playerID).some((a) => a.cardId === action.cardId)
						)
							return INVALID_MOVE;
						G.spent.push(children(G.table, G.target).pop()!);
						if (!play(G.table, hand(playerID), action)) return INVALID_MOVE;
						G.table.nodes[action.cardId].faceUp = true;
						G.passes = 0;
						const { rank, suit } = face(G, action.cardId);
						G.suit = rank === '8' ? '' : suit;
					},
					transitions: [{ event: 'endTurn', when: ({ G }) => !!G.suit }]
				},
				choose: {
					metadata: {
						label: 'Choose suit',
						rules: { move: { text: 'After playing an eight, name the suit for the next player.' } }
					},
					enumerate: ({ G }): [SelectAction][] =>
						G.suit ? [] : suits.map((label) => [{ type: 'select', label, cardIds: [] }]),
					move: ({ G }, choice: SelectAction) => {
						if (G.suit || !suits.includes(choice.label)) return INVALID_MOVE;
						G.suit = choice.label;
					},
					transitions: [{ event: 'endTurn' }]
				},
				take: {
					metadata: {
						label: 'Draw a card',
						rules: {
							move: {
								text: 'Instead of playing, draw one and end your turn. Shuffle old discards to refill the stock.'
							}
						}
					},
					enumerate: ({ G }) =>
						G.suit && (G.spent.length || stack(G.table, setup.stock).container.children.length)
							? [[]]
							: [],
					move: ({ G, playerID, random }) => {
						if (!G.suit) return INVALID_MOVE;
						const stock = stack(G.table, setup.stock);
						if (!stock.container.children.length) {
							stock.container.children = random.Shuffle(G.spent);
							G.spent = [];
						}
						const id = stock.container.children[0];
						if (!id || !transfer(G.table, id, stock.id, hand(playerID))) return INVALID_MOVE;
						G.table.nodes[id].faceUp = false;
						G.passes = 0;
					},
					transitions: [{ event: 'endTurn' }]
				},
				pass: {
					metadata: {
						label: 'Pass',
						rules: { move: { text: 'Pass if neither drawing nor playing is possible.' } }
					},
					enumerate: ({ G, playerID }) =>
						G.suit &&
						!G.spent.length &&
						!stack(G.table, setup.stock).container.children.length &&
						!playable(G, playerID).length
							? [[]]
							: [],
					move: ({ G, playerID }) => {
						if (
							!G.suit ||
							G.spent.length ||
							stack(G.table, setup.stock).container.children.length ||
							playable(G, playerID).length
						)
							return INVALID_MOVE;
						G.passes++;
					},
					transitions: [{ event: 'endTurn' }]
				}
			}
		}
	},
	endIf: ({ G, ctx }) => {
		const winner = ctx.playOrder.find((seat) => !children(G.table, hand(seat)).length);
		if (winner !== undefined) return { winner };
		if (G.passes === ctx.numPlayers) return { draw: true };
	}
} satisfies TableGame<G>;
