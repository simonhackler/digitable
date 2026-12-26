import { Texture } from 'pixi.js';
import type { RulesView } from '@svg-table/table/rules';
import type { BoardGameRoomState, Component } from 'boardgame-server/src/sync/schema/MyRoomState';
import { connectRoomAnimations } from './animations/room-animations';
import type { Animator } from './animations/animator';
import type { ParsedSvg } from './initComponent';
import type { TableConnection } from './room-types';

type Options = Omit<Parameters<typeof connectRoomAnimations>[1], 'refreshStrokes'> & {
	room: TableConnection;
	animator: Animator;
	cards: Map<string, ParsedSvg>;
	add: (component: Component, state: BoardGameRoomState) => void;
	remove: (component: Component) => void;
	refreshTableItemPlacement: (id: string) => void;
	view: (view: RulesView) => void;
};

export function connectRules(options: Options) {
	const { room, cards, items, hand, animator } = options;
	let state = room.state;
	const transitions = connectRoomAnimations(room, { ...options, refreshStrokes() {} }, true);
	const textures = new Map<string, Promise<Texture>>();
	const loading = new Set<string>();
	const fronts = new Set<string>();
	const subscriptions: (() => void)[] = [];
	let revision: number | undefined;

	function texture(url: string) {
		const cached = textures.get(url);
		if (cached) return cached;
		const image = new Image();
		image.src = url;
		const next = image
			.decode()
			.then(() => Texture.from(image, true))
			.finally(() => loading.delete(url));
		loading.add(url);
		textures.set(url, next);
		return next;
	}

	function prepare(id: string) {
		if (cards.has(id)) return;
		const { width, height } = state.positions.get(id)!;
		const back = state.backs.get(state.components.get(id)!.backId!)!.url;
		const front = state.faces?.get(id)?.url;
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
			changes.faces.onAdd(({ url }, id) => {
				const card = cards.get(id);
				if (card) {
					card.front = () => texture(url);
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
		// Keep public objects, but never carry hand sprites or a previously
		// authorized front texture across an access change.
		for (const [id, component] of state.components) {
			if (
				!room.state.components.has(id) ||
				items.get(id)?.isInHand ||
				(fronts.has(id) && !room.state.faces?.has(id))
			)
				remove(component, id);
		}
		state = room.state;
		const allowed = new Set(
			[...(state.faces?.values() ?? []), ...(state.backs?.values() ?? [])].map((art) => art.url)
		);
		for (const [url, pending] of textures) {
			if (allowed.has(url)) continue;
			textures.delete(url);
			void pending.then((value) => value.destroy(true));
		}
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
			// Card faces load lazily when Pixi first collects their sprites.
			if (!loading.size) return;
			await Promise.all([...loading].map((url) => textures.get(url)));
			await animator.settled();
		},
		leave: () => hand.transition(animator, false),
		enter: () => hand.transition(animator, true)
	});
	const rejected = room.onRejected(update);
	update();
	return {
		...transitions,
		destroy() {
			unbind();
			unsubscribe();
			rejected();
			transitions.destroy();
			for (const pending of textures.values()) void pending.then((value) => value.destroy(true));
			textures.clear();
		}
	};
}
