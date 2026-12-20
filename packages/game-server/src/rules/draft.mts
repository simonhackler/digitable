import { INVALID_MOVE } from 'boardgame.io/core';
import { children, play, transfer, type PlayAction, type TableState } from '@svg-table/table';
import { games } from '@svg-table/table/games';
import { draw, shuffle, stack } from '@svg-table/table/setup';
import { setup } from '@digitable/western-cards/setup';
import { westernBindings } from './setups.mjs';
import type { TableGame } from './runtime.mjs';

type G = {
	startingPosition: number;
	table: TableState;
	finished: string[];
	rows: string[];
	discard: string;
};
const packet = 'rules:packet';

function emptyCell(G: G, row: string) {
	return children(G.table, row).find((cell) => !children(G.table, cell).length);
}

// Adapted from boardgameio-graphs/src/lib/code-flow/examples/draft.ts.
export const westernDraft = {
	name: 'western-draft',
	minPlayers: games['western-draft'].minPlayers,
	maxPlayers: games['western-draft'].maxPlayers,
	disableUndo: true,
	setup: function shuffleAndChooseStarter({ ctx, random }, table): G {
		const root = children(table, table.rootId);
		const { discard, rows } = westernBindings(table);
		const deck = stack(table, setup.drawPile);
		shuffle(table, setup.drawPile, random);
		for (const id of deck.container.children) {
			table.nodes[id].faceUp = false;
			table.nodes[id].visible = true;
		}
		table.nodes[packet] = {
			id: packet,
			x: 0,
			y: 0,
			container: { children: [] },
			hand: { owner: '' }
		};
		root.push(packet);
		return {
			table,
			rows,
			discard,
			startingPosition: random.Die(ctx.numPlayers) - 1,
			finished: []
		};
	},
	playerView: ({ G, ctx, playerID }) => {
		if (ctx.gameover) return { status: 'Draft complete', faceUp: [] };
		if (ctx.phase === 'draft' && ctx.currentPlayer === playerID)
			return { status: 'Choose a card for your tableau', faceUp: children(G.table, packet) };
		if (ctx.phase === 'inspect' && playerID !== null) {
			const stage = ctx.activePlayers?.[playerID];
			if (stage === 'waiting') return { status: 'Inspect your cards', faceUp: [] };
			if (stage === 'looking')
				return {
					status: 'Looking at your cards',
					faceUp: children(G.table, G.rows[Number(playerID)]).flatMap((cell) =>
						children(G.table, cell)
					)
				};
		}
		return { status: 'Waiting for the other player', faceUp: [] };
	},
	phases: {
		draft: {
			start: true,
			turn: {
				order: {
					first: ({ G }) => G.startingPosition,
					next: ({ ctx }) => (ctx.playOrderPos + 1) % ctx.playOrder.length
				},
				minMoves: 1,
				maxMoves: 1,
				onBegin: function drawPacketIfEmpty({ G, ctx }) {
					G.table.nodes[packet].hand.owner = ctx.currentPlayer;
					if (children(G.table, packet).length) return;
					for (let i = 0; i < ctx.numPlayers + 1; i++) {
						if (!draw(G.table, setup.drawPile, packet)) throw new Error('Cannot draw packet');
					}
				},
				onEnd: function discardLastCard({ G }) {
					const cards = children(G.table, packet);
					if (cards.length === 1 && !transfer(G.table, cards[0], packet, G.discard))
						throw new Error('Cannot discard final card');
				}
			},
			moves: {
				pick: {
					redact: true,
					client: false,
					enumerate: ({ G, playerID }): [PlayAction][] => {
						const targetNodeId = G.rows[Number(playerID)];
						if (!emptyCell(G, targetNodeId)) return [];
						return children(G.table, packet).map((cardId) => [
							{ type: 'play', cardId, targetNodeId }
						]);
					},
					move: ({ G, playerID }, action: PlayAction) => {
						if (action.targetNodeId !== G.rows[Number(playerID)]) return INVALID_MOVE;
						const cell = emptyCell(G, action.targetNodeId);
						if (!cell || !play(G.table, packet, { ...action, targetNodeId: cell }))
							return INVALID_MOVE;
						G.table.nodes[action.cardId].owner = playerID;
					}
				}
			},
			endIf: function everyoneHasFourCards({ G }) {
				return G.rows.every((row) => !emptyCell(G, row));
			},
			next: 'inspect'
		},
		inspect: {
			turn: {
				activePlayers: { all: 'waiting' },
				stages: {
					waiting: {
						moves: {
							look: {
								metadata: { label: 'Look at my cards' },
								enumerate: () => [[]],
								move: () => {},
								transitions: [{ event: 'setStage', target: 'looking' }]
							}
						}
					},
					looking: {
						moves: {
							hide: {
								metadata: { label: 'Hide my cards' },
								enumerate: () => [[]],
								move: ({ G, playerID }) => {
									G.finished.push(playerID);
								},
								transitions: [{ event: 'endStage' }]
							}
						}
					}
				}
			},
			endIf: function everyoneFinishedLooking({ G, ctx }) {
				return G.finished.length === ctx.numPlayers;
			},
			next: 'ready'
		},
		ready: {}
	},
	endIf: function draftComplete({ ctx }) {
		if (ctx.phase === 'ready') return { draftComplete: true };
	}
} satisfies TableGame<G>;
