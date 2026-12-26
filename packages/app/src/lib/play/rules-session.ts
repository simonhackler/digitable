import { Texture } from 'pixi.js';
import type { RulesView } from '@svg-table/table/rules';
import type { BoardGameRoomState, Component } from 'boardgame-server/src/sync/schema/MyRoomState';
import { connectRoomAnimations } from './animations/room-animations';
import type { ParsedSvg } from './initComponent';
import type { TableConnection } from './room-types';

type Options = Omit<Parameters<typeof connectRoomAnimations>[1], 'refreshStrokes'> & {
	room: TableConnection;
	cards: Map<string, ParsedSvg>;
	add: (component: Component, state: BoardGameRoomState) => void;
	remove: (component: Component) => void;
	refreshTableItemPlacement: (id: string) => void;
	view: (view: RulesView) => void;
};

export function connectRules(options: Options) {
	const { room, cards, items, hand } = options;
	const { state, callbacks } = room;
	const transitions = connectRoomAnimations(room, { ...options, refreshStrokes() {} }, true);
	const textures = new Map<string, Promise<Texture>>();
	let revision: number | undefined;

	function texture(url: string) {
		const cached = textures.get(url);
		if (cached) return cached;
		const image = new Image();
		image.src = url;
		const next = image.decode().then(() => Texture.from(image, true));
		textures.set(url, next);
		return next;
	}

	function prepare(id: string) {
		if (cards.has(id)) return;
		const { width, height } = state.positions.get(id)!;
		const back = state.backs.get(state.components.get(id)!.backId!)!.url;
		const front = state.faces?.get(id)?.url;
		cards.set(id, {
			id,
			width,
			height,
			back: () => texture(back),
			front: () => texture(front ?? back)
		});
	}

	const changes = callbacks(state);
	changes.components.onAdd((component, id) => {
		if (component.type === 'card') prepare(id);
		else for (const child of state.stacks.get(id)!.componentIds) prepare(child);
		options.add(component, state);
	});
	changes.components.onRemove((component, id) => {
		const item = items.get(id);
		if (item && hand.hasItem(item)) hand.removeItem(item);
		options.remove(component);
		cards.delete(id);
	});
	changes.faces.onAdd(({ url }, id) => {
		const card = cards.get(id);
		if (card) card.front = () => texture(url);
		items.get(id)?.clientFlippable?.sync({ isFaceUp: true });
	});
	changes.faces.onRemove((_, id) => {
		// The outgoing face is still needed for the flip animation.
		items.get(id)?.clientFlippable?.sync({ isFaceUp: false });
	});

	function update() {
		const record = state.seats.values().next().value;
		if (!record) return;
		const play =
			revision !== undefined && record.revision === revision + 1 && record.playedCard
				? { playerId: record.playedBy, cardId: record.playedCard }
				: undefined;
		revision = record.revision;
		const held = [...record.hand];
		options.view({
			seat: record.seat,
			revision,
			choices: JSON.parse(record.choices),
			status: record.status,
			hand: held
		});
		for (const item of hand.boardGameItems) {
			if (held.includes(item.id)) continue;
			transitions.remember(item);
			hand.removeItem(item);
			options.refreshTableItemPlacement(item.id);
		}
		// New pile members can arrive after their stack's array callbacks.
		for (const [id, stack] of state.stacks) items.get(id)?.clientStack?.sync(stack);
		transitions.update(play);
	}

	const unsubscribe = room.subscribe(update, () => {
		revision = undefined;
		transitions.reset();
	});
	const rejected = room.onRejected(update);
	update();
	return {
		...transitions,
		destroy() {
			unsubscribe();
			rejected();
			transitions.destroy();
			for (const pending of textures.values()) void pending.then((value) => value.destroy(true));
			textures.clear();
		}
	};
}
