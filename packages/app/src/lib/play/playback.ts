import { Decoder, getDecoderStateCallbacks } from '@colyseus/schema';
import { BoardGameRoomState } from 'boardgame-server/src/sync/schema/MyRoomState';
import { z } from 'zod';
import type { TableConnection, TablePresenter } from './room-types';
import { RulesSubmissions, type Rejected } from './rules-submissions.svelte';

const request = z.object({ revision: z.number().int().nonnegative(), id: z.string() });
export const rejection = z.object({
	rejected: request.extend({ code: z.enum(['expired', 'busy', 'unavailable']) })
});
const frame = z.object({
	revision: z.number().int().nonnegative(),
	timestamp: z.number().nonnegative(),
	bytes: z.instanceof(Uint8Array)
});
export const batch = z.object({
	seat: z.string(),
	active: z.array(z.string()),
	restore: z.array(frame),
	frames: z.array(frame),
	accepted: request.extend({ committedRevision: z.number().int().positive() }).optional()
});

// One connection for the running table, one decoder for the current perspective.
// The worker retains the actual recording; only cursors survive perspective changes.
export class TablePlayback implements TableConnection {
	private cursors = new Map<string, number>();
	private decoder = new Decoder(new BoardGameRoomState());
	private change?: () => void;
	private reset?: () => void;
	private presenter?: TablePresenter;
	private closed = false;
	callbacks = getDecoderStateCallbacks(this.decoder);
	sessionId = '';
	readonly submissions = new RulesSubmissions((request) => this.send('rules:move', request));

	constructor(readonly send: TableConnection['send']) {}

	get state() {
		return this.decoder.state;
	}

	cursor(seat: string) {
		return this.cursors.get(seat) ?? 0;
	}

	subscribe(change: () => void, reset: () => void, presenter?: TablePresenter) {
		this.change = change;
		this.reset = reset;
		this.presenter = presenter;
		return () => {
			if (this.change === change) this.destroy();
		};
	}

	reject(outcome: Rejected) {
		if (!this.submissions.reject(outcome)) return false;
		this.change?.();
		return true;
	}

	leave() {
		return this.presenter?.leave();
	}

	// Route teardown releases the presenter, not the project-owned game.
	destroy() {
		this.change = undefined;
		this.reset = undefined;
		this.presenter = undefined;
	}

	close() {
		this.closed = true;
		this.submissions.reset('closed');
		this.destroy();
	}

	async present(
		{ seat, restore, frames }: z.infer<typeof batch>,
		advance: (revision: number) => void,
		reveal: () => void
	) {
		// If the route is closed mid-handoff, leave the last *completed*
		// cursor in place. Confirmation on return replays the interrupted move.
		const presenter = this.presenter;
		const catchingUp = restore.length > 0 && frames.length > 0;
		const interrupted = () =>
			this.closed || (catchingUp && (!presenter || this.presenter !== presenter));
		if (interrupted()) return false;
		const decode = (step: z.infer<typeof frame>) => {
			this.decoder.decode(step.bytes);
			const record = this.state.seats.get(seat);
			if (this.state.seats.size !== 1 || record?.revision !== step.revision)
				throw new Error('Could not restore the recorded table for this player.');
			this.submissions.view(record.revision);
		};
		if (restore.length) {
			this.submissions.reset();
			this.decoder = new Decoder(new BoardGameRoomState());
			this.sessionId = seat;
			for (const step of restore) decode(step);
			this.callbacks = getDecoderStateCallbacks(this.decoder);
			const revision = restore.at(-1)!.revision;
			advance(revision);
			this.reset?.();
			this.change?.();
			// Render the restored board behind the handoff cover before revealing it.
			await this.presenter?.settled();
			if (interrupted()) return false;
			reveal();
			await this.presenter?.enter();
			if (interrupted()) return false;
			this.cursors.set(seat, revision);
		}
		for (const step of frames) {
			if (seat !== this.sessionId || step.revision !== this.cursor(seat) + 1)
				throw new Error('Missing a move in the recorded game.');
			decode(step);
			advance(step.revision);
			this.change?.();
			await this.presenter?.settled();
			if (interrupted()) return false;
			this.cursors.set(seat, step.revision);
		}
		return true;
	}
}
