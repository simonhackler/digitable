import { Texture } from 'pixi.js';
import type { RulesView } from '@svg-table/table/rules';
import { projectTable } from 'boardgame-server/src/rooms/project-table';
import {
	BoardGameRoomState,
	Player,
	type Component
} from 'boardgame-server/src/rooms/schema/MyRoomState';
import { connectRoomAnimations } from './animations/room-animations';
import type { ParsedSvg } from './initComponent';
import type { PlayRoom } from './room-types';

type Options = Omit<Parameters<typeof connectRoomAnimations>[1], 'refreshStrokes'> & {
	room: PlayRoom;
	cards: Map<string, ParsedSvg>;
	add: (component: Component, state: BoardGameRoomState) => void;
	remove: (component: Component) => void;
	view: (view: RulesView) => void;
};

// Private snapshots use the same schema projection as freeform, but never put
// private cards into the room's synchronized (public) state.
export function connectRules(options: Options) {
	const { room, cards, items, hand } = options;
	const state = new BoardGameRoomState();
	const player = new Player(room.sessionId);
	state.players.set(room.sessionId, player);
	const transitions = connectRoomAnimations(room, { ...options, refreshStrokes() {} }, state);
	const textures = new Map<string, Promise<Texture>>();
	let revision = -1;

	function texture(url: string) {
		const cached = textures.get(url);
		if (cached) return cached;
		const image = new Image();
		image.src = url;
		const next = image.decode().then(() => Texture.from(image, true));
		textures.set(url, next);
		return next;
	}

	const unsubscribe = room.onMessage<RulesView>('rules:view', (view) => {
		if (view.revision < revision) return;
		const play = view.revision === revision + 1 ? view.play : undefined;
		revision = view.revision;
		options.view(view);
		for (const node of Object.values(view.table.nodes)) {
			if (node.hand?.owner === view.seat) node.hand.owner = room.sessionId;
		}
		const before = new Map(state.components);
		projectTable(view.table, state);

		for (const item of hand.boardGameItems) {
			if (player.hand.has(item.id)) continue;
			transitions.remember(item);
			hand.removeItem(item);
		}
		for (const [id, component] of before) {
			if (state.components.has(id)) continue;
			options.remove(component);
			cards.delete(id);
		}
		// Lazy textures: a concealed card can be revealed later without replacing
		// its Pixi object. Resolve only artwork actually present in this view.
		for (const [id, art] of Object.entries(view.art)) {
			const card = cards.get(id);
			const backUrl = view.images[art.back];
			const frontUrl = view.images[art.front ?? art.back];
			const back = () => texture(backUrl);
			// The flip to the back still needs the previously visible face.
			const front = art.front === undefined && card ? card.front : () => texture(frontUrl);
			if (card) Object.assign(card, { front, back });
			else cards.set(id, { id, width: art.width, height: art.height, front, back });
		}
		for (const [id, component] of state.components) {
			if (!before.has(id)) options.add(component, state);
		}
		for (const id of before.keys()) {
			const item = items.get(id);
			if (!item) continue;
			item.clientStack?.sync(state.stacks.get(id)!);
			item.clientFlippable?.sync(state.flippable.get(id)!);
			item.clientPosition?.sync(state.positions.get(id)!);
		}
		transitions.update(play);
	});

	const sync = () => room.send('rules:sync');
	room.onReconnect(sync);
	sync();
	return {
		...transitions,
		destroy() {
			unsubscribe();
			room.onReconnect.remove(sync);
			transitions.destroy();
			for (const pending of textures.values()) void pending.then((value) => value.destroy(true));
			textures.clear();
		}
	};
}
