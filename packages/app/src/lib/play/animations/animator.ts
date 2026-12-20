import type { Ticker } from 'pixi.js';

export type Animator = ReturnType<typeof createAnimator>;
type MotionId = string | symbol;

export function easeOutCubic(progress: number) {
	return 1 - (1 - progress) ** 3;
}

type Motion = {
	duration: number;
	frame: (progress: number) => void;
	dispose: () => void;
};

// Each object owns at most one visual transition. Disposing it only releases
// presentation resources; the game has already applied the target state.
export function createAnimator(ticker: Ticker) {
	const active = new Map<MotionId, Motion & { elapsed: number }>();
	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

	function cancel(id: MotionId) {
		const motion = active.get(id);
		active.delete(id);
		motion?.dispose();
	}

	function clear() {
		for (const id of active.keys()) cancel(id);
	}

	function tick(time: Ticker) {
		for (const [id, motion] of active) {
			motion.elapsed += time.elapsedMS;
			if (motion.elapsed >= motion.duration) {
				cancel(id);
				continue;
			}
			motion.frame(motion.elapsed / motion.duration);
		}
	}

	ticker.add(tick);
	reduced.addEventListener('change', clear);
	return {
		cancel,
		clear,
		get reduced() {
			return reduced.matches;
		},
		start(id: MotionId, motion: Motion) {
			cancel(id);
			if (reduced.matches || motion.duration <= 0) {
				motion.dispose();
				return;
			}
			active.set(id, { ...motion, elapsed: 0 });
			motion.frame(0);
		},
		destroy() {
			clear();
			ticker.remove(tick);
			reduced.removeEventListener('change', clear);
		}
	};
}
