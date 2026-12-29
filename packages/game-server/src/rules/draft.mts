import { INVALID_MOVE } from 'boardgame.io/core';
import {
	children,
	play,
	slotAccepts,
	transfer,
	type PlayAction,
	type TableState
} from '@svg-table/table';
import { draw, grid, shuffle, stack } from '@svg-table/table/setup';
import { setup } from '@digitable/western-cards/setup';
import type { TableGame } from '@digitable/rules-runtime';

type G = {
	startingPosition: number;
	table: TableState;
	finished: string[];
	rows: string[];
	discard: string;
};
const packet = 'rules:packet';

export function westernBindings(table: TableState) {
	const deck = stack(table, setup.drawPile);
	const discard = stack(table, setup.discardPile);
	const rows = [grid(table, setup.tableau1), grid(table, setup.tableau2)];
	if (table.nodes[packet]) throw new Error('Reserved draft node ID');
	if (deck.container.children.length < 12) throw new Error('drawPile needs at least 12 cards.');
	if (discard.container.children.length || discard.deckName !== deck.deckName)
		throw new Error('discardPile must be an empty stack for the same deck as drawPile.');
	for (const row of rows) {
		if (
			!slotAccepts(row.slot, deck.deckName) ||
			row.container.children.length !== 4 ||
			row.container.children.some((cell) => children(table, cell).length)
		)
			throw new Error(
				'tableau1 and tableau2 must be empty four-cell grids accepting the draw pile.'
			);
	}
	return { discard: discard.id, rows: rows.map((row) => row.id) };
}

function emptyCell(G: G, row: string) {
	return children(G.table, row).find((cell) => !children(G.table, cell).length);
}

// Adapted from boardgameio-graphs/src/lib/code-flow/examples/draft.ts.
export const game = {
	name: 'western-draft',
	metadata: {
		label: 'Western Cards',
		description: 'Draft four cards each, then inspect your own tableau once.',
		rules: {
			setup: { text: 'Shuffle the draw pile and choose a random starting player.' },
			playerView: {
				text: 'Only the active player sees the packet. Keep tableaus hidden until private inspection.'
			},
			endIf: { text: 'The draft ends once both players have hidden their cards.' }
		}
	},
	minPlayers: 2,
	maxPlayers: 2,
	disableUndo: true,
	setup: function shuffleAndChooseStarter({ ctx, random }, table): G {
		if (!table) throw new Error('Western Cards requires a table setup.');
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
			metadata: {
				label: 'Draft four cards',
				description: 'Take one card, pass the packet, then discard the last card.',
				rules: { endIf: { text: 'Everyone has four cards.' } }
			},
			start: true,
			turn: {
				metadata: {
					label: 'One secret pick',
					rules: {
						order: { text: 'Start with the player chosen at setup, then pass clockwise.' },
						onBegin: { text: 'If the packet is empty, draw one card per player plus one extra.' },
						onEnd: { text: 'If only one card remains, discard it face down.' }
					}
				},
				order: {
					first: ({ G }) => G.startingPosition,
					next: ({ ctx }) => (ctx.playOrderPos + 1) % ctx.playOrder.length
				},
				minMoves: 1,
				maxMoves: 1,
				onBegin: function drawPacketIfEmpty({ G, ctx }) {
					G.table.nodes[packet].hand!.owner = ctx.currentPlayer;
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
					metadata: {
						label: 'Take a card',
						rules: {
							move: { text: 'Place one card face down in the next empty space on your tableau.' },
							enumerate: { text: 'Offer each card in the packet.' }
						}
					},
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
			metadata: {
				label: 'Inspect once',
				rules: { endIf: { text: 'Everyone has finished looking.' } }
			},
			turn: {
				metadata: { label: 'Private inspection' },
				activePlayers: { all: 'waiting' },
				stages: {
					waiting: {
						metadata: { label: 'Face down' },
						moves: {
							look: {
								metadata: { label: 'Look at my cards' },
								ignoreStaleStateID: true,
								enumerate: () => [[]],
								move: () => {},
								transitions: [{ event: 'setStage', target: 'looking' }]
							}
						}
					},
					looking: {
						metadata: { label: 'Private view' },
						moves: {
							hide: {
								metadata: { label: 'Hide my cards' },
								ignoreStaleStateID: true,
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
		ready: { metadata: { label: 'Ready to play', description: 'All cards stay face down.' } }
	},
	endIf: function draftComplete({ ctx }) {
		if (ctx.phase === 'ready') return { draftComplete: true };
	}
} satisfies TableGame<G>;
