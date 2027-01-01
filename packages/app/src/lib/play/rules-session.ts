import { Texture } from 'pixi.js';
import { resolve } from '$app/paths';
import type { RulesLayout, RulesView } from '@svg-table/table/rules';
import type { BoardGameRoomState, Component } from 'boardgame-server/src/sync/schema/MyRoomState';
import { connectRoomAnimations } from './animations/room-animations';
import type { Animator } from './animations/animator';
import type { ParsedSvg } from './initComponent';
import type { TableConnection } from './room-types';

export type RulesBoard = RulesLayout & {
	images: ReadonlyMap<string, HTMLImageElement | HTMLCanvasElement>;
	background: string | null;
};

// Start every download in the lobby; create textures only for rendered assets.
export function preloadArtwork(playtestId: string, assets: string[]) {
	const images = new Map<string, HTMLImageElement>();
	for (const digest of assets) {
		const image = new Image();
		image.src = resolve('/api/playtests/[playtestId]/assets/[digest]', { playtestId, digest });
		images.set(digest, image);
	}
	return images;
}

export function rulesTextures(images: RulesBoard['images']) {
	const textures = new Map<string, Promise<Texture>>();
	async function load(assetId: string) {
		const image = images.get(assetId);
		if (!image) throw new Error('Missing artwork');
		if (image instanceof HTMLImageElement) await image.decode();
		return Texture.from(image, true);
	}
	return {
		get(assetId: string) {
			const cached = textures.get(assetId);
			if (cached) return cached;
			const pending = load(assetId);
			textures.set(assetId, pending);
			return pending;
		},
		destroy() {
			for (const pending of textures.values())
				void pending.then(
					(texture) => texture.destroy(true),
					() => {}
				);
			textures.clear();
		}
	};
}

type Options = Omit<Parameters<typeof connectRoomAnimations>[1], 'refreshStrokes'> & {
	texture: (assetId: string) => Promise<Texture>;
	room: TableConnection;
	animator: Animator;
	cards: Map<string, ParsedSvg>;
	add: (component: Component, state: BoardGameRoomState) => void;
	remove: (component: Component) => void;
	refreshTableItemPlacement: (id: string) => void;
	view: (view: RulesView) => void;
};

export function connectRules(options: Options) {
	const { room, cards, items, hand, animator, texture } = options;
	let state = room.state;
	const transitions = connectRoomAnimations(room, { ...options, refreshStrokes() {} }, true);
	const fronts = new Set<string>();
	const subscriptions: (() => void)[] = [];
	let revision: number | undefined;

	function prepare(id: string) {
		if (cards.has(id)) return;
		const { width, height } = state.positions.get(id)!;
		const back = state.components.get(id)!.backId!;
		const front = state.faces?.get(id)?.assetId;
		if (front) fronts.add(id);
		cards.set(id, {
			id,
			width,
			height,
			back: () => texture(back),
			front: () => texture(front ?? back)
		});
	}

	function remove(component: Component, id: string) {
		const item = items.get(id);
		if (item && hand.hasItem(item)) {
			if (revision !== undefined) options.animations.depart(item);
			hand.removeItem(item);
		}
		options.remove(component);
		cards.delete(id);
		fronts.delete(id);
	}

	function bind() {
		const changes = room.callbacks(state);
		subscriptions.push(
			changes.components.onAdd((component, id) => {
				const retained = items.get(id)?.clientPosition;
				if (retained) {
					retained.sharedValues.component = component;
					retained.sharedValues.sessionId = room.sessionId;
					return;
				}
				if (component.type === 'card') prepare(id);
				else for (const child of state.stacks.get(id)!.componentIds) prepare(child);
				options.add(component, state);
			}),
			changes.components.onRemove(remove),
			changes.faces.onAdd(({ assetId }, id) => {
				const card = cards.get(id);
				if (card) {
					card.front = () => texture(assetId);
					fronts.add(id);
				}
				items.get(id)?.clientFlippable?.sync({ isFaceUp: true });
			}),
			changes.faces.onRemove((_, id) => {
				// The outgoing face is still needed for the flip animation.
				items.get(id)?.clientFlippable?.sync({ isFaceUp: false });
			})
		);
	}

	function unbind() {
		for (const stop of subscriptions.splice(0)) stop();
	}

	function update() {
		const record = state.seats.values().next().value;
		if (!record) return;
		const incremental = revision !== undefined && record.revision === revision + 1;
		const play =
			incremental && record.playedCard
				? { playerId: record.playedBy, cardId: record.playedCard }
				: undefined;
		const draw =
			incremental && record.drawnFrom
				? { from: record.drawnFrom, player: record.drawnBy, card: record.drawnCard }
				: undefined;
		revision = record.revision;
		const held = [...record.hand];
		// A retained item can switch decoders. Sync its placement from this
		// frame rather than subscribing it permanently to one LayoutNode.
		for (const [id, item] of items) {
			const position = state.positions.get(id);
			if (position) item.clientPosition?.sync(position);
		}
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
		const packet = incremental && !draw && !hand.boardGameItems.size && held.length;
		transitions.update(play, draw);
		if (packet) void hand.transition(animator, true);
	}

	function reset() {
		revision = undefined;
		transitions.reset();
		if (state === room.state) return;
		unbind();
		// Retain the shared textures, but clear private card associations.
		for (const [id, component] of state.components) {
			if (
				!room.state.components.has(id) ||
				items.get(id)?.isInHand ||
				(fronts.has(id) && !room.state.faces?.has(id))
			)
				remove(component, id);
		}
		state = room.state;
		bind();
	}

	bind();
	const unsubscribe = room.subscribe(update, reset, {
		async settled() {
			// A covered hand has zero alpha, so Pixi will not collect its
			// faces until it starts moving. Prepare those textures as well.
			const prepared = [...hand.boardGameItems].map((item) => {
				const card = cards.get(item.id);
				return state.faces?.has(item.id) ? card?.front() : card?.back();
			});
			await Promise.all([animator.settled(), ...prepared]);
		},
		leave: () => hand.transition(animator, false),
		enter: () => hand.transition(animator, true)
	});
	update();
	return {
		...transitions,
		destroy() {
			unbind();
			unsubscribe();
			transitions.destroy();
		}
	};
}
