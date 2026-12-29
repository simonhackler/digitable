import type { RulesRequest } from '@svg-table/table/rules';

export type Accepted = RulesRequest & { committedRevision: number };
export type Rejected = RulesRequest & { code: 'expired' | 'busy' | 'unavailable' };

// A patch can be another seat's commit. Only the sender's receipt tells us
// which revision to wait for, and it can arrive on either side of that patch.
export class RulesSubmissions {
	private pending?: RulesRequest & { committedRevision?: number };
	private revision = -1;
	private timer?: ReturnType<typeof setTimeout>;
	status = $state<
		'ready' | 'pending' | 'expired' | 'backoff' | 'retry' | 'reconnecting' | 'closed'
	>('ready');

	constructor(
		private send: (request: RulesRequest) => void,
		private resync?: () => void
	) {}

	get blocked() {
		return !['ready', 'expired', 'retry'].includes(this.status);
	}

	submit(request: RulesRequest) {
		if (this.blocked || request.revision !== this.revision) return;
		this.pending = request;
		this.status = 'pending';
		this.watch();
		this.send(request);
	}

	// A full table can queue 20 one-second moves. Watch for stalled progress,
	// not total queue time. Local play has its own worker watchdog.
	private watch() {
		if (!this.resync) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(this.resync, 15_000);
	}

	private matches(outcome: RulesRequest) {
		return (
			this.pending &&
			this.pending.committedRevision === undefined &&
			this.pending.revision === outcome?.revision &&
			this.pending.id === outcome.id
		);
	}

	accept(outcome: Accepted) {
		if (!this.matches(outcome)) return false;
		const { committedRevision } = outcome;
		if (!Number.isSafeInteger(committedRevision) || committedRevision <= outcome.revision)
			return false;
		this.pending = outcome;
		this.view(this.revision);
		return true;
	}

	view(revision: number) {
		if (this.pending && revision > this.revision) this.watch();
		if (revision !== this.revision && !this.blocked) this.status = 'ready';
		this.revision = revision;
		if (
			this.pending?.committedRevision !== undefined &&
			revision >= this.pending.committedRevision
		) {
			clearTimeout(this.timer);
			this.pending = undefined;
			this.status = 'ready';
		}
		if (this.status === 'reconnecting') this.status = 'ready';
	}

	reject(outcome: Rejected) {
		if (!this.matches(outcome)) return false;
		if (!['expired', 'busy', 'unavailable'].includes(outcome.code)) return false;
		clearTimeout(this.timer);
		this.pending = undefined;
		if (outcome.code === 'expired') {
			this.status = 'expired';
			return true;
		}
		this.status = 'backoff';
		this.timer = setTimeout(() => (this.status = 'retry'), 1000);
		return true;
	}

	reset(status: 'reconnecting' | 'closed' = 'reconnecting') {
		clearTimeout(this.timer);
		this.revision = -1;
		this.pending = undefined;
		this.status = status;
	}
}
