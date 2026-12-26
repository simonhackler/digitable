import type { Encoder, StateView } from '@colyseus/schema';
import type { BoardGameRoomState } from './schema/MyRoomState';

// Animation hints (playedCard, playedBy) travel inside the filtered Seat.
// Never record the unfiltered state, action arguments or a decoder's objects.
export type PresentationFrame = {
	revision: number;
	timestamp: number;
	bytes: Uint8Array;
};

export function recordTimeline(
	encoder: Encoder<BoardGameRoomState>,
	views: Map<string, StateView>
) {
	const history = new Map<string, PresentationFrame[]>();
	const started = performance.now();

	function snapshot(seat: string, offset: number): PresentationFrame {
		const view = views.get(seat)!;
		return {
			revision: encoder.state.seats.get(seat)!.revision,
			timestamp: performance.now() - started,
			bytes: Uint8Array.from(encoder.encodeAllView(view, offset, { offset }))
		};
	}

	const initial = encoder.encodeAll().byteLength;
	for (const [seat, view] of views) {
		history.set(seat, [snapshot(seat, initial)]);
		view.changes.clear();
	}
	encoder.discardChanges();

	return {
		record() {
			const timestamp = performance.now() - started;
			const offset = encoder.encode().byteLength;
			for (const [seat, view] of views) {
				const revision = encoder.state.seats.get(seat)!.revision;
				// Each view starts at the end of the same shared prefix. Copy the
				// encoded range before another view or move reuses the buffer.
				const bytes = Uint8Array.from(encoder.encodeView(view, offset, { offset }));
				history.get(seat)!.push({ revision, timestamp, bytes });
			}
			encoder.discardChanges();
		},
		latest(seat: string) {
			return history.get(seat)!.at(-1)!;
		},
		live(seat: string) {
			return snapshot(seat, encoder.encodeAll().byteLength);
		},
		// Restore silently through the cursor. Only later frames are animated.
		since(seat: string, cursor: number) {
			const frames = history.get(seat)!;
			if (!Number.isInteger(cursor) || cursor < 0 || cursor >= frames.length)
				throw new Error('Invalid presentation cursor.');
			return { restore: frames.slice(0, cursor + 1), frames: frames.slice(cursor + 1) };
		}
	};
}
