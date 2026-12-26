import { Container, Sprite, Texture, type Application } from 'pixi.js';
import { CardContainer, type BoardGameItemNew } from '$lib/pixi/item';
import type { ParsedSvg } from '../initComponent';
import { easeOutCubic, type Animator } from './animator';
import { interpolatePose, screenPose, type VisualPose } from './visual-pose';

type Flight = {
	from: VisualPose;
	to?: () => VisualPose | undefined;
	duration: number;
	faceUp?: boolean;
	previousFace?: boolean;
	previousCard?: string;
	arc?: number;
	lift?: number;
	grip?: { x: number; y: number };
	shuffle?: boolean;
};

function topCard(item: BoardGameItemNew, faceUp: boolean) {
	const ids = item.clientStack?.clientStackState.componentIds;
	if (!ids) return item.id;
	return ids[faceUp ? 0 : ids.length - 1];
}

// Share the card loader's cached textures. Disposing a flight destroys only
// its sprites, never a texture still in use by the board.
function face(card: ParsedSvg, faceUp: boolean) {
	const sprite = new Sprite({ texture: Texture.WHITE, anchor: 0.5 });
	(faceUp ? card.front() : card.back()).then(
		(texture) => {
			if (sprite.destroyed) return;
			const size = sprite.getSize();
			sprite.texture = texture;
			sprite.setSize(size);
		},
		(error) => console.error(`Could not render moving card ${card.id}`, error)
	);
	return sprite;
}

export function createCardAnimations(
	app: Application,
	cards: ReadonlyMap<string, ParsedSvg>,
	animator: Animator
) {
	const layer = app.stage.addChild(new Container({ label: 'Card flights', eventMode: 'passive' }));
	const poses = new Map<string, VisualPose>();
	const targets = new WeakMap<Container, BoardGameItemNew>();

	function destination(item: BoardGameItemNew) {
		if (item.destroyed || !item.parent) return;
		const card = cards.get(
			topCard(item, item.clientFlippable?.clientFlippableState.isFaceUp ?? true)
		);
		// During a two-card stack's removal Colyseus may already have cleared
		// its contents. The old container still has its original dimensions.
		if (!card) return screenPose(item.itemContainer, item.contentLocalBounds());
		const content = item.itemContainer;
		// Pixi layout scales the leaf inside a hand wrapper, not the wrapper itself.
		return screenPose(content instanceof CardContainer ? content.frontSprite : content, card);
	}

	function pose(item: BoardGameItemNew) {
		return poses.get(item.id) ?? destination(item);
	}

	// No destination object exists in this perspective. Animate only a
	// card back, independent of the lifetime of the source hand or pile.
	function depart(item: BoardGameItemNew, to?: VisualPose) {
		const from = pose(item);
		const card = cards.get(topCard(item, false));
		if (!from || !card || animator.reduced) return;
		const end = to ?? { ...from, y: app.screen.height + from.height };
		const sprite = layer.addChild(face(card, false));
		animator.start(Symbol('Departing back'), {
			duration: to ? 300 : 180,
			frame(progress) {
				const current = interpolatePose(from, end, easeOutCubic(progress));
				sprite.position.set(current.x, current.y);
				sprite.rotation = current.rotation;
				sprite.setSize(current.width, current.height);
			},
			dispose: () => sprite.destroy()
		});
	}

	function animate(item: BoardGameItemNew, flight: Flight) {
		animator.cancel(item.id);
		if (animator.reduced || item.destroyed) return;
		const up = flight.faceUp ?? item.clientFlippable?.clientFlippableState.isFaceUp ?? true;
		const card = cards.get(topCard(item, up));
		if (!card) return;
		const old = flight.previousCard ? cards.get(flight.previousCard) : card;
		const flip = flight.previousFace !== undefined && flight.previousFace !== up;
		const group = layer.addChild(new Container());
		const shadow = group.addChild(
			new Sprite({ texture: Texture.WHITE, anchor: 0.5, tint: 0x000000 })
		);
		const bottom = flight.shuffle ? group.addChild(face(card, up)) : null;
		const front = group.addChild(face(card, up));
		const back = flip && old ? group.addChild(face(old, !up)) : null;
		const { from, grip } = flight;

		// The destination remains laid out and can be grabbed immediately.
		// A traveller going to another player's hand must never be selectable.
		if (!flight.to && !grip) {
			group.eventMode = 'static';
			group.cursor = 'pointer';
			targets.set(group, item);
		} else {
			group.eventMode = 'none';
		}
		const alpha = item.alpha;
		item.alpha = 0;
		animator.start(item.id, {
			duration: flight.duration,
			frame(progress) {
				const to = flight.to ? flight.to() : destination(item);
				if (!to || item.destroyed) {
					animator.cancel(item.id);
					return;
				}
				const t = easeOutCubic(progress);
				const current = interpolatePose(from, to, t);
				const wave = Math.sin(progress * Math.PI);
				const lift = (flight.lift ?? 0) * (1 - t) + (flight.arc ?? 0) * wave;
				if (grip) {
					// Only the size eases during pickup. The pointer never lags.
					current.x = to.x + (to.width - current.width) * (grip.x - 0.5);
					current.y = to.y + (to.height - current.height) * (grip.y - 0.5);
				} else {
					current.y -= lift;
				}
				poses.set(item.id, current);
				group.position.set(current.x, current.y);
				group.rotation = current.rotation;
				const width = current.width * (flip ? Math.abs(Math.cos(progress * Math.PI)) : 1);
				front.setSize(width, current.height);
				if (back) {
					back.setSize(width, current.height);
					back.visible = progress < 0.5;
					front.visible = !back.visible;
				}
				if (bottom) {
					const split = Math.sin(progress * Math.PI * 2) * wave;
					bottom.setSize(width, current.height);
					front.x = width * split * 0.38;
					bottom.x = -front.x;
					front.rotation = split * 0.12;
					bottom.rotation = -front.rotation;
				}
				shadow.setSize(width, current.height);
				shadow.y = 2 + lift * 0.45;
				shadow.alpha = Math.min(0.2, lift * 0.025);
			},
			dispose() {
				poses.delete(item.id);
				if (!item.destroyed) item.alpha = alpha;
				group.destroy({ children: true });
			}
		});
	}

	function reflow(hand: Set<BoardGameItemNew>, change: () => void) {
		const before = new Map<BoardGameItemNew, VisualPose>();
		for (const item of hand) {
			if (poses.has(item.id)) continue; // An existing flight already follows its target.
			const from = destination(item);
			if (from) before.set(item, from);
		}
		change();
		for (const [item, from] of before) {
			if (hand.has(item)) animate(item, { from, duration: 160 });
		}
	}

	function clear() {
		for (const id of poses.keys()) animator.cancel(id);
	}

	return {
		pose,
		depart,
		flightPose: (id: string) => poses.get(id),
		animate,
		reflow,
		target: (node: Container) => targets.get(node),
		cancel: animator.cancel,
		clear,
		destroy() {
			clear();
			layer.destroy({ children: true });
		}
	};
}
