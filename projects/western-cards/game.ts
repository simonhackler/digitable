import { INVALID_MOVE } from 'boardgame.io/core';
import {
	children,
	play,
	slotAccepts,
	transfer,
	type PlayAction,
	type SelectAction,
	type TableState
} from '@svg-table/table';
import { draw, grid, stack } from '@svg-table/table/setup';
import { setup } from './setup/setup.generated';
import type { TableGame } from '@digitable/rules-runtime';

type G = {
	startingPosition: number;
	table: TableState;
	finished: string[];
	rows: string[];
	discard: string;
	bombs: string[];
	dice: string[];
	spent: string[];
	die: string | null;
	round: number;
	shots: number[];
	lastPlaced: number;
	hit: { owner: string; card: string; peek: string | null } | null;
	trophies: string[][];
	winner: string | null;
	result: string;
};
const packet = 'rules:packet';

function face(table: TableState, id: string) {
	const fields = table.nodes[id].card?.fields;
	const effect = fields?.effect_zone;
	const value = Number(fields?.dice_value || fields?.dice_image?.match(/dice_([1-6])\./)?.[1]);
	if (effect === 'BOMB') return { effect, value: 0 };
	if (
		!effect ||
		!['Shoot', 'Peek', 'Switch', 'DIE'].includes(effect) ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > 6
	)
		throw new Error('Western cards need an effect_zone and a die value from 1 to 6.');
	return { effect, value };
}

export function westernBindings(table: TableState) {
	const deck = stack(table, setup.drawPile);
	const discard = stack(table, setup.discardPile);
	const rows = [grid(table, setup.tableau1), grid(table, setup.tableau2)];
	if (table.nodes[packet]) throw new Error('Reserved draft node ID');
	// The authored pile contains definitions. Each physical copy has its own ID
	// but uses the same artwork and spreadsheet data as its definition.
	const bombs: string[] = [];
	const dice: string[] = [];
	const targets: string[] = [];
	const copies: [string, string][] = [];
	for (const id of deck.container.children) {
		const { effect } = face(table, id);
		const count = Number(table.nodes[id].card?.fields?.Copies || 1);
		if (!Number.isInteger(count) || count < 1 || count > 100)
			throw new Error('Copies must be between 1 and 100.');
		const pile = effect === 'BOMB' ? bombs : effect === 'DIE' ? dice : targets;
		for (let i = 0; i < count; i++) {
			const key = i ? `rules:copy:${i}:${id}` : id;
			if (i && table.nodes[key]) throw new Error('Reserved card copy ID');
			if (i) copies.push([id, key]);
			pile.push(key);
		}
	}
	if (targets.length < 9 || bombs.length < 2 || !dice.length)
		throw new Error(
			'Western Cards needs nine ordinary cards, two bombs and at least one die card.'
		);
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
	return { discard: discard.id, rows: rows.map((row) => row.id), targets, dice, bombs, copies };
}

function tableau(G: G, seat: string) {
	return children(G.table, G.rows[Number(seat)]).flatMap((cell, index) =>
		children(G.table, cell).map((id) => ({ id, cell, position: index + 1 }))
	);
}

function opponent(seat: string) {
	return seat === '0' ? '1' : '0';
}

function selection(label: string, ...cardIds: string[]): [SelectAction] {
	return [{ type: 'select', label, cardIds }];
}

function choices(G: G, seat: string): [SelectAction][] {
	const hit = G.hit;
	if (hit && hit.owner !== seat) return [];
	if (hit?.peek) return [selection('Hide peek')];
	const theirs = tableau(G, opponent(seat));
	if (!hit) return theirs.map((card) => selection(`Position ${card.position}`, card.id));
	const { effect } = face(G.table, hit.card);
	if (effect === 'Switch') {
		const mine = tableau(G, seat).filter((card) => card.id !== hit.card);
		return mine.flatMap((a) =>
			theirs.map((b) => selection(`Switch · My ${a.position} ↔ their ${b.position}`, a.id, b.id))
		);
	}
	return theirs.map((card) =>
		selection(`${effect === 'Shoot' ? 'Fire back' : 'Peek'} · Position ${card.position}`, card.id)
	);
}

function legal(G: G, seat: string, action: SelectAction) {
	return (
		action?.type === 'select' &&
		Array.isArray(action.cardIds) &&
		choices(G, seat).some(
			([option]) =>
				option.cardIds.length === action.cardIds.length &&
				option.cardIds.every((id, i) => id === action.cardIds[i])
		)
	);
}

function canExplode(G: G, seat: string) {
	const cards = tableau(G, opponent(seat));
	return cards.length === 1 && face(G.table, cards[0].id).effect === 'BOMB';
}

function prompt(G: G, seat: string, turnOwner: string) {
	const hit = G.hit;
	if ((hit?.owner ?? turnOwner) !== seat) return 'Waiting for the other player.';
	if (!hit)
		return canExplode(G, seat) ? 'Shoot or trigger the last bomb.' : 'Shoot an opponent’s card.';
	if (hit.peek) return 'Hide your peek to continue.';
	switch (face(G.table, hit.card).effect) {
		case 'Shoot':
			return 'Fire back.';
		case 'Switch':
			return 'Choose your card, then an opponent’s.';
		default:
			return 'Peek at an opponent’s card.';
	}
}

type Random = { Shuffle: (ids: string[]) => string[] };

function drawDie(G: G, random: Random) {
	if (!G.dice.length) {
		G.dice = random.Shuffle(G.spent);
		G.spent = [];
	}
	const die = G.dice.shift()!;
	G.die = die;
	const pile = stack(G.table, setup.drawPile);
	Object.assign(G.table.nodes[die], {
		x: pile.x,
		y: (pile.y + G.table.nodes[G.discard].y) / 2,
		faceUp: true
	});
	children(G.table, G.table.rootId).push(die);
}

function discardDie(G: G) {
	const root = children(G.table, G.table.rootId);
	const die = G.die!;
	root.splice(root.indexOf(die), 1);
	G.table.nodes[die].faceUp = false;
	G.spent.push(die);
	G.die = null;
}

function fire(G: G, seat: string, target: string, random: Random) {
	const owner = opponent(seat);
	const { effect, value } = face(G.table, target);
	const die = face(G.table, G.die!).value;
	const row = tableau(G, owner);
	const { position, cell } = row.find((card) => card.id === target)!;
	discardDie(G);
	const shot = `Player ${Number(seat) + 1} fired ${die} at position ${position}`;
	if (effect === 'BOMB') {
		G.table.nodes[target].faceUp = true;
		G.winner = owner;
		G.result = `${shot}: bomb!`;
	} else if (die === value) {
		G.result = `${shot}: ${effect}!`;
		// Switch can leave a player without a bomb. Their last hit eliminates
		// them immediately; an eliminated player cannot retaliate.
		if (row.length === 1) {
			children(G.table, cell).pop();
			G.trophies[Number(seat)].push(target);
			G.winner = seat;
			return;
		}
		G.hit = { owner, card: target, peek: null };
		if (effect === 'Shoot') drawDie(G, random);
	} else {
		G.result = `${shot}: miss.`;
	}
}

function resolve(
	G: G,
	seat: string,
	action: SelectAction,
	random: Random
): void | typeof INVALID_MOVE {
	const hit = G.hit;
	if (!hit || !legal(G, seat, action)) return INVALID_MOVE;
	const { effect } = face(G.table, hit.card);
	const [a, b] = action.cardIds;
	const shooter = opponent(seat);
	if (effect === 'Peek' && !hit.peek) {
		hit.peek = a;
		return;
	}
	if (effect === 'Switch') {
		const mine = tableau(G, seat).find((card) => card.id === a)!;
		const theirs = tableau(G, shooter).find((card) => card.id === b)!;
		children(G.table, mine.cell)[0] = b;
		children(G.table, theirs.cell)[0] = a;
		G.table.nodes[a].owner = shooter;
		G.table.nodes[b].owner = seat;
		G.lastPlaced = Number(seat);
		G.result = `Player ${Number(seat) + 1} switched position ${mine.position} with ${theirs.position}.`;
	}
	// Remove the hit before another shot can target it. Each link has its own shooter.
	const cell = tableau(G, seat).find((card) => card.id === hit.card)!.cell;
	children(G.table, cell).pop();
	G.trophies[Number(shooter)].push(hit.card);
	G.hit = null;
	if (effect === 'Shoot') fire(G, seat, a, random);
}

// Adapted from boardgameio-graphs/src/lib/code-flow/examples/draft.ts.
export const game = {
	name: 'western-cards',
	metadata: {
		label: 'Western Cards',
		description: 'Draft three cards, hide a bomb, then survive the shootout.',
		rules: {
			setup: {
				text: 'Set aside the bombs and shuffle the die cards separately. Shuffle the ordinary cards and choose a random starting player.'
			},
			playerView: {
				text: 'Only the active player sees the packet. Placed bombs are public until the shootout. Inspect your own cards once. Die cards and hits are public; only the player using Peek sees its target.'
			},
			endIf: { text: 'Only one player is left standing. A player with no cards is out.' }
		}
	},
	minPlayers: 2,
	maxPlayers: 2,
	disableUndo: true,
	setup: function shuffleAndChooseStarter({ ctx, random }, table): G {
		if (!table) throw new Error('Western Cards requires a table setup.');
		const root = children(table, table.rootId);
		const { discard, rows, bombs, dice, targets, copies } = westernBindings(table);
		const deck = stack(table, setup.drawPile);
		for (const [source, id] of copies) {
			const original = table.nodes[source];
			table.nodes[id] = { ...original, id, card: { ...original.card } };
		}
		for (const id of [...targets, ...bombs, ...dice]) {
			table.nodes[id].faceUp = false;
			table.nodes[id].visible = true;
		}
		deck.container.children = random.Shuffle(targets);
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
			finished: [],
			bombs,
			dice: random.Shuffle(dice),
			spent: [],
			die: null,
			round: 0,
			shots: [0, 0],
			lastPlaced: 0,
			hit: null,
			trophies: [[], []],
			winner: null,
			result: ''
		};
	},
	playerView: ({ G, ctx, playerID }) => {
		if (ctx.gameover)
			return {
				status: `${G.result} ${G.winner === playerID ? 'You win' : 'You lose'}.`,
				faceUp: []
			};
		if (ctx.phase === 'draft' && ctx.currentPlayer === playerID)
			return { status: 'Choose a card for your tableau', faceUp: children(G.table, packet) };
		if (ctx.phase === 'Place bomb' || ctx.phase === 'inspect') {
			const stage = playerID === null ? undefined : ctx.activePlayers?.[playerID];
			const faceUp = ctx.playOrder.flatMap((seat) =>
				tableau(G, seat)
					.filter(
						({ id }) =>
							(seat === playerID && stage === 'looking') || face(G.table, id).effect === 'BOMB'
					)
					.map(({ id }) => id)
			);
			if (ctx.phase === 'Place bomb' && ctx.currentPlayer === playerID)
				return {
					status: 'Place your bomb face up anywhere in your row. Cards slide over to make room.',
					faceUp: [...faceUp, ...children(G.table, packet)]
				};
			if (stage === 'waiting') return { status: 'Inspect your cards', faceUp };
			if (stage === 'looking') return { status: 'Looking at your cards', faceUp };
			return { status: 'Waiting for the other player', faceUp };
		}
		if (ctx.phase === 'ready' && playerID !== null) {
			const hit = G.hit;
			const die = G.die ? `Die: ${face(G.table, G.die).value}.` : '';
			const index = Number(playerID);
			const status = [
				`Round ${G.round} · Player ${index + 1} · Shots: ${G.shots[index]}/3 · Trophies: ${G.trophies[index].length}.`,
				G.result,
				die,
				prompt(G, playerID, ctx.currentPlayer)
			]
				.filter(Boolean)
				.join(' ');
			const faceUp = hit ? [hit.card] : [];
			if (hit?.peek && hit.owner === playerID) faceUp.push(hit.peek);
			if (G.die) faceUp.push(G.die);
			return { status, faceUp };
		}
		return { status: 'Waiting for the other player', faceUp: [] };
	},
	phases: {
		draft: {
			metadata: {
				label: 'Draft cards',
				description: 'Take one card, pass the packet, then discard the last card.',
				rules: { endIf: { text: 'Everyone has three cards.' } }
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
						if (tableau(G, playerID).length >= 3) return [];
						return children(G.table, packet).map((cardId) => [
							{ type: 'play', cardId, targetNodeId }
						]);
					},
					move: ({ G, playerID }, action: PlayAction) => {
						if (action?.type !== 'play' || action.targetNodeId !== G.rows[Number(playerID)])
							return INVALID_MOVE;
						const cell = children(G.table, action.targetNodeId)[tableau(G, playerID).length];
						if (!cell || !play(G.table, packet, { ...action, targetNodeId: cell }))
							return INVALID_MOVE;
						G.table.nodes[action.cardId].owner = playerID;
					},
					inputs: {}
				}
			},
			endIf: function everyoneHasThreeCards({ G, ctx }) {
				return ctx.playOrder.every((seat) => tableau(G, seat).length === 3);
			},
			next: 'Place bomb'
		},
		'Place bomb': {
			metadata: { rules: { endIf: { text: 'Every player has placed their bomb' } } },
			turn: {
				metadata: { rules: { onBegin: { text: 'Give the current player one bomb in hand.' } } },
				order: { first: ({ G }) => G.startingPosition, next: ({ ctx }) => 1 - ctx.playOrderPos },
				onBegin: ({ G, ctx }) => {
					const bomb = G.bombs.pop();
					if (!bomb || children(G.table, packet).length) throw new Error('Cannot deal a bomb');
					G.table.nodes[packet].hand!.owner = ctx.currentPlayer;
					children(G.table, packet).push(bomb);
				},
				minMoves: 1,
				maxMoves: 1
			},
			moves: {
				PlaceBomb: {
					metadata: {
						label: 'Place bomb',
						rules: {
							move: {
								text: 'Insert your bomb face up anywhere in your row. Slide the remaining cards along without changing their order. Turn the bombs face down when everyone has finished inspecting.'
							},
							enumerate: { text: 'Offer all four spaces in your row, including occupied spaces.' }
						}
					},
					redact: true,
					client: false,
					enumerate: ({ G, playerID }): [PlayAction][] => {
						const [cardId] = children(G.table, packet);
						if (!cardId || G.table.nodes[packet].hand!.owner !== playerID) return [];
						return children(G.table, G.rows[Number(playerID)]).map((targetNodeId) => [
							{ type: 'play', cardId, targetNodeId }
						]);
					},
					move: ({ G, playerID }, action: PlayAction) => {
						const cells = children(G.table, G.rows[Number(playerID)]);
						const index = cells.indexOf(action?.targetNodeId);
						if (
							action?.type !== 'play' ||
							index < 0 ||
							G.table.nodes[packet].hand!.owner !== playerID ||
							children(G.table, packet)[0] !== action.cardId ||
							tableau(G, playerID).length !== 3
						)
							return INVALID_MOVE;
						for (let i = cells.length - 1; i > index; i--) {
							const from = cells[i - 1];
							if (!transfer(G.table, children(G.table, from)[0], from, cells[i]))
								return INVALID_MOVE;
						}
						if (!play(G.table, packet, action)) return INVALID_MOVE;
						G.table.nodes[action.cardId].owner = playerID;
						G.lastPlaced = Number(playerID);
					}
				}
			},
			endIf: ({ G, ctx }) => ctx.playOrder.every((seat) => tableau(G, seat).length === 4),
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
		ready: {
			metadata: {
				label: 'Shootout',
				description: 'All cards stay face down.',
				rules: {
					onBegin: {
						text: 'Start a new round with three normal shots per surviving player.'
					},
					onEnd: { text: 'Clear the completed round’s shot counters before repeating Shootout.' },
					endIf: {
						text: 'Every surviving player has taken three normal shots and all effects and retaliatory shots have been resolved.'
					}
				}
			},
			onBegin: ({ G }) => {
				G.round++;
			},
			// A self-transition checks endIf again before the next onBegin.
			onEnd: ({ G }) => {
				G.shots = [0, 0];
			},
			endIf: ({ G }) => !G.hit && G.shots.every((count) => count === 3),
			turn: {
				metadata: {
					rules: {
						onBegin: { text: 'Show a fresh die card before the shooter picks a target.' },
						order: {
							text: 'Players with the fewest face-down cards shoot first. Break ties in favor of whoever most recently placed a card in front of them. Keep this order for three cycles, one normal shot per turn. Skip eliminated players. A player with only a bomb is still in the game.'
						}
					}
				},
				order: {
					first: ({ G }) => {
						const left = tableau(G, '0').length;
						const right = tableau(G, '1').length;
						return left === right ? G.lastPlaced : left < right ? 0 : 1;
					},
					next: ({ ctx }) => 1 - ctx.playOrderPos
				},
				onBegin: ({ G, random }) => drawDie(G, random),
				activePlayers: { currentPlayer: 'Shootout' },
				stages: {
					Shootout: {
						metadata: { label: 'Choose a shot' },
						moves: {
							shoot: {
								metadata: {
									label: 'Shoot',
									description: 'Choose an opponents face down card. ',
									rules: {
										move: {
											text: 'Draw a fresh die card face up and choose one opponent’s face-down card. Count one normal shot. If the target is a bomb, immediately eliminate the shooter. If the values match, reveal the target and let its owner resolve the effect. Otherwise leave the target face down. Discard the die card after the shot. Whenever the die deck is empty, shuffle its discards to refill it.'
										}
									}
								},
								inputs: {},
								redact: true,
								client: false,
								enumerate: ({ G, playerID }) => choices(G, playerID),
								move: ({ G, playerID, random }, action: SelectAction) => {
									if (G.hit || !legal(G, playerID, action)) return INVALID_MOVE;
									G.shots[Number(playerID)]++;
									fire(G, playerID, action.cardIds[0], random);
								},
								transitions: [
									{
										event: 'setActivePlayers',
										players: { others: 'Hit' },
										metadata: { rules: { when: { text: 'A non-bomb card matches the die.' } } },
										when: ({ G }) => !!G.hit
									},
									{ event: 'endTurn', label: 'Miss or bomb' }
								]
							},
							CallBomb: {
								metadata: {
									label: 'Explode',
									rules: {
										move: {
											text: 'Choose an opponent whose only remaining face-down card is a bomb. Eliminate that opponent immediately. This uses one normal shot. Eliminated players take no further actions.'
										}
									}
								},
								client: false,
								enumerate: ({ G, playerID }) => (canExplode(G, playerID) ? [[]] : []),
								move: ({ G, playerID }) => {
									if (!canExplode(G, playerID)) return INVALID_MOVE;
									G.shots[Number(playerID)]++;
									discardDie(G);
									G.table.nodes[tableau(G, opponent(playerID))[0].id].faceUp = true;
									G.winner = playerID;
									G.result = 'The last bomb exploded!';
								},
								transitions: [{ event: 'endTurn' }]
							}
						}
					},
					Hit: {
						metadata: { label: 'Hit', actor: 'The hit player' },
						moves: {
							ResolveEffect: {
								metadata: {
									label: 'Resolve effect',
									description: 'Reveal ',
									rules: {
										move: {
											text: 'The hit player resolves only the effect on the revealed card.\n\nSwitch: Choose one of your face-down cards and one opponent’s face-down card. Swap them face down. Bombs may be swapped.\n\nPeek: Secretly look at one opponent’s face-down card, then hide it again.\n\nShoot: Draw a fresh die card and fire back at one of the shooter’s face-down cards. Apply the same hit, miss, bomb and die discard rules as Shoot. Retaliations can chain and never use a normal shot.\n\nAutomatically give each revealed hit card to the player who hit it as a trophy when its effect resolves. Trophies grant no bonus. Finish the entire chain before ending the turn.'
										}
									}
								},
								redact: true,
								client: false,
								enumerate: ({ G, playerID }) => choices(G, playerID),
								move: ({ G, playerID, random }, action: SelectAction) =>
									resolve(G, playerID, action, random),
								transitions: [
									{
										event: 'setStage',
										target: 'Hit',
										metadata: {
											rules: { when: { text: 'Keep the private Peek open until hidden.' } }
										},
										when: ({ G }) => !!G.hit?.peek
									},
									{
										event: 'setActivePlayers',
										players: { currentPlayer: 'Hit' },
										metadata: { rules: { when: { text: 'Retaliation hits the turn owner.' } } },
										when: ({ G, ctx }) => G.hit?.owner === ctx.currentPlayer
									},
									{
										event: 'setActivePlayers',
										players: { others: 'Hit' },
										metadata: { rules: { when: { text: 'Retaliation hits the opponent.' } } },
										when: ({ G, ctx }) => !!G.hit && G.hit.owner !== ctx.currentPlayer
									},
									{ event: 'endTurn', label: 'Effects resolved' }
								]
							}
						}
					}
				}
			},
			moves: {},
			next: 'ready'
		}
	},
	endIf: ({ G }) => {
		if (G.winner !== null) return { winner: G.winner };
	}
} satisfies TableGame<G>;
