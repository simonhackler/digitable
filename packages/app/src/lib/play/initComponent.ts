import type { SchemaCallbackProxy } from '@colyseus/schema';
import { Container, Sprite, Texture } from 'pixi.js';
import { BoardGameItemNew, CardContainer } from '$lib/pixi/item';
import { assert } from '$lib/utils/assert';
import {
	type BoardGameRoomState,
	type Component
} from 'boardgame-server/src/sync/schema/MyRoomState';
import {
	ClientFlippable,
	ClientPosition,
	ClientStack,
	type SharedClientValues
} from './frontend-components/position';
import type { TableConnection } from './room-types';

export interface ParsedSvg {
	id: string;
	width: number;
	height: number;
	front: () => Promise<Texture>;
	back: () => Promise<Texture>;
}

export interface InitComponentDependencies {
	boardContainer: Container;
	boardGameItems: Map<string, BoardGameItemNew>;
	configureItem?: (item: BoardGameItemNew) => void;
}

class CardFace extends Container {
	private load?: () => void;

	constructor(card: ParsedSvg, faceUp: boolean) {
		super();
		// Sprite's width and height setters preserve the layout when the texture changes.
		const sprite = new Sprite({ texture: Texture.WHITE, width: card.width, height: card.height });
		this.addChild(sprite);
		this.load = () => {
			void (faceUp ? card.front() : card.back()).then(
				(texture) => {
					if (!sprite.destroyed) sprite.texture = texture;
				},
				(error) => console.error(`Could not render card ${card.id}`, error)
			);
		};
	}

	// Pixi collects a face only when its whole subtree is visible. Unlike
	// onRender, this costs nothing per frame for cards hidden inside stacks.
	override collectRenderablesSimple(...args: Parameters<Container['collectRenderablesSimple']>) {
		this.load?.();
		this.load = undefined;
		super.collectRenderablesSimple(...args);
	}
}

export function initComponent(
	deps: InitComponentDependencies,
	cards: ReadonlyMap<string, ParsedSvg>,
	component: Component,
	state: BoardGameRoomState,
	s: SchemaCallbackProxy<BoardGameRoomState> | undefined,
	room: TableConnection
) {
	const { boardContainer, boardGameItems } = deps;

	const sharedClientValues: SharedClientValues = {
		component,
		room,
		sessionId: room.sessionId,
		s
	};

	let boardGameItem: BoardGameItemNew;
	if (component.type == 'stack') {
		const stack = state.stacks.get(component.id);
		assert(stack, 'Stack not found in state');
		const stacks: BoardGameItemNew[] = [];
		for (const id of stack.componentIds) {
			if (!boardGameItems.has(id)) {
				initComponent(deps, cards, state.components.get(id)!, state, s, room);
			}
			stacks.push(boardGameItems.get(id)!);
		}
		assert(stacks.length > 0, 'Stack has no items');

		let frontendPosition: ClientPosition | null = null;
		const position = state.positions.get(component.id);
		if (position) {
			frontendPosition = new ClientPosition(sharedClientValues, position);
		}

		const stackContainer = new Container();
		const stackSpriteLayer = new Container();
		stackContainer.addChild(stackSpriteLayer);

		for (const item of stacks) {
			item.visible = false;
			item.renderable = false;
		}
		function rebuild(frontendFlip: ClientFlippable | null) {
			for (const child of stackSpriteLayer.removeChildren()) {
				child.destroy({ children: true });
			}

			const isFaceUp = frontendFlip !== null ? frontendFlip.clientFlippableState.isFaceUp : true;
			if (!stacks.length) return;
			const index = isFaceUp ? 0 : stacks.length - 1;
			const card = cards.get(stacks[index].id);
			assert(card, 'Stack card not found');
			for (let offset = 10; offset >= 0; offset -= 5) {
				const sprite = new CardFace(card, isFaceUp);
				sprite.position.set(-offset, offset);
				stackSpriteLayer.addChild(sprite);
			}
		}

		const flippable = state.flippable.get(component.id);
		let frontendFlip: ClientFlippable | null = null;
		if (flippable) {
			frontendFlip = new ClientFlippable(sharedClientValues, flippable);
			frontendFlip.onFlipped.subscribe((_flippable) => {
				rebuild(frontendFlip);
			});
		}
		rebuild(frontendFlip);

		const clientStack = new ClientStack(sharedClientValues, stack);
		clientStack.onAdded.subscribe(({ id, index }) => {
			const newItem = boardGameItems.get(id);
			assert(newItem, `Stack item ${id} not found`);
			newItem.visible = false;
			stacks.splice(index, 0, newItem);
			rebuild(frontendFlip);
		});
		clientStack.onRemoved.subscribe((item) => {
			stacks.splice(
				stacks.findIndex((x) => x.id == item),
				1
			);
			rebuild(frontendFlip);
		});
		clientStack.onReordered.subscribe((nextIds) => {
			const nextItems: BoardGameItemNew[] = [];
			for (const id of nextIds) {
				const item = boardGameItems.get(id);
				assert(item, `Stack item ${id} not found`);
				nextItems.push(item);
			}
			stacks.length = 0;
			stacks.push(...nextItems);
			rebuild(frontendFlip);
		});

		boardGameItem = new BoardGameItemNew(
			stackContainer,
			component.id,
			frontendPosition,
			frontendFlip,
			clientStack
		);
	} else {
		const card = cards.get(component.id);
		assert(card, `Card ${component.id} not found`);
		if (boardGameItems.has(card.id)) {
			return;
		}
		const cardContainer = new CardContainer(
			new CardFace(card, true),
			new CardFace(card, false),
			card
		);

		let frontendPosition: ClientPosition | null = null;
		const position = state.positions.get(component.id);
		if (position) {
			frontendPosition = new ClientPosition(sharedClientValues, position);
		}
		let frontendFlip: ClientFlippable | null = null;

		const flippable = state.flippable.get(component.id);
		if (flippable) {
			frontendFlip = new ClientFlippable(sharedClientValues, flippable);
			cardContainer.showFace(frontendFlip.clientFlippableState.isFaceUp);
			frontendFlip.onFlipped.subscribe((flippable) => {
				cardContainer.showFace(flippable.isFaceUp);
			});
		}

		boardGameItem = new BoardGameItemNew(
			cardContainer,
			component.id,
			frontendPosition,
			frontendFlip,
			null,
			{ width: card.width, height: card.height }
		);
	}
	boardGameItems.set(component.id, boardGameItem);

	// boardGameItem.scale.set(0.5);
	deps.configureItem?.(boardGameItem);
	boardGameItem.eventMode = 'static';
	boardGameItem.cursor = 'pointer';
	boardContainer.addChild(boardGameItem);
}
