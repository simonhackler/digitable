import assert from 'node:assert/strict';
import { Decoder, Encoder, StateView } from '@colyseus/schema';
import { Artwork, BoardGameRoomState, Seat } from '../src/sync/schema/MyRoomState';
import { recordTimeline } from '../src/sync/timeline';

describe('recorded table perspectives', () => {
	it('restores an earlier cursor and replays only the faces visible at each revision', () => {
		const room = new BoardGameRoomState();
		const encoder = new Encoder(room);
		const views = new Map<string, StateView>();
		const bomb = new Artwork('public bomb');
		const peek = new Artwork('private peek');
		room.faces.set('bomb', bomb);
		room.faces.set('peek', peek);
		for (const seat of ['0', '1']) {
			const view = new StateView();
			const record = new Seat();
			record.seat = seat;
			record.choices = `private choices ${seat}`;
			record.hand.push(`card ${seat}`);
			room.seats.set(seat, record);
			view.add(record);
			views.set(seat, view);
		}
		const timeline = recordTimeline(encoder, views);
		const live = (seat: string) => {
			const decoder = new Decoder(new BoardGameRoomState());
			decoder.decode(timeline.live(seat).bytes);
			return decoder.state.toJSON();
		};
		const snapshots = [live('1')];
		for (let revision = 1; revision <= 4; revision++) {
			for (const [seat, view] of views) {
				const record = room.seats.get(seat)!;
				record.revision = revision;
				if (revision === 1) record.hand.pop();
				if (revision === 2) view.add(bomb);
				if (revision === 3 && seat === '0') view.add(peek);
				if (revision === 4) {
					view.remove(bomb);
					if (seat === '0') view.remove(peek);
					record.hand.push(`new card ${seat}`);
				}
			}
			timeline.record();
			snapshots.push(live('1'));
		}
		const { restore, frames } = timeline.since('1', 1);
		assert.deepEqual(
			restore.map((frame) => frame.revision),
			[0, 1]
		);
		assert.deepEqual(
			frames.map((frame) => frame.revision),
			[2, 3, 4]
		);
		const decoder = new Decoder(new BoardGameRoomState());
		for (const { revision, bytes } of [...restore, ...frames]) {
			assert.doesNotMatch(new TextDecoder().decode(bytes), /private peek|private choices 0|card 0/);
			decoder.decode(bytes);
			assert.deepEqual(decoder.state.toJSON(), snapshots[revision]);
			assert.equal(!!decoder.state.faces?.has('bomb'), revision === 2 || revision === 3);
		}
		const owner = new Decoder(new BoardGameRoomState());
		for (const step of timeline.since('0', 3).restore) owner.decode(step.bytes);
		assert.equal(owner.state.faces.get('peek')?.url, 'private peek');
	});
});
