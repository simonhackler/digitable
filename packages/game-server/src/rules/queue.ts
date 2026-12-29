import type { Execution, Submission } from '@digitable/rules-runtime';
import type { RulesRequest } from '@svg-table/table/rules';
import { isRequest, type projection } from '../sync/runtime';

type Match = ReturnType<typeof projection>;
type Result = { committedRevision: number } | { code: 'expired' | 'busy' | 'unavailable' };
type Sender = {
	session: string;
	ownsSeat(): boolean;
	reply(request: RulesRequest, result: Result): void;
};
type Host = {
	move(base: Execution, submission: Submission, signal: AbortSignal): Promise<Execution | null>;
	save(base: number, next: Execution): Promise<void>;
	broadcast(): void;
	stop(reason: 'save' | 'projection'): void;
};

// Each pending entry holds references to one validated offer. No history of
// checkpoints, client payloads or unbounded promise chain per connection.
export function submissions(match: Match, host: Host, clock = () => performance.now()) {
	const pending = new Map<
		string,
		{ request: RulesRequest; sender: Sender; controller: AbortController }
	>();
	const rate = new Map<string, { start: number; attempts: number }>();
	let tail = Promise.resolve();
	let closed = false;
	let saving = false;

	function close() {
		closed = true;
		for (const { controller } of pending.values()) controller.abort();
	}

	function submit(seat: string, sender: Sender, request: unknown) {
		if (!isRequest(request) || closed || !sender.ownsSeat()) return;
		const prior = pending.get(seat);
		if (
			prior &&
			prior.sender.session === sender.session &&
			prior.request.id === request.id &&
			prior.request.revision === request.revision
		)
			return;
		const now = clock();
		const window = rate.get(seat);
		if (!window || now - window.start >= 1000) rate.set(seat, { start: now, attempts: 1 });
		else if (++window.attempts > 8) return sender.reply(request, { code: 'busy' });
		const choice = match.resolve(seat, request, sender.session);
		if (!choice) return sender.reply(request, { code: 'expired' });
		if (prior) return sender.reply(request, { code: 'busy' });
		const controller = new AbortController();
		pending.set(seat, { request, sender, controller });
		const valid = () => !closed && !controller.signal.aborted && sender.ownsSeat();
		async function execute(): Promise<Result> {
			if (!valid() || !match.resolve(seat, choice, sender.session)) return { code: 'expired' };
			const base = match.execution;
			const revision = base.checkpoint.state._stateID;
			const next = await host.move(
				base,
				{ seat, revision: choice.revision, action: choice.action },
				controller.signal
			);
			if (!next || !valid() || base !== match.execution) return { code: 'expired' };
			if (next.checkpoint.state._stateID !== revision + 1) return { code: 'unavailable' };
			const apply = match.stage(next, choice);
			// From this point the conditional database write decides the outcome.
			// A disconnect can prevent acknowledgement, never roll back a commit.
			saving = true;
			let durable = false;
			try {
				await host.save(revision, next);
				durable = true;
				if (!closed) {
					apply();
					host.broadcast();
				}
				return { committedRevision: revision + 1 };
			} catch {
				close();
				host.stop(durable ? 'projection' : 'save');
				return { code: 'unavailable' };
			} finally {
				saving = false;
			}
		}
		tail = tail
			.then(async () => {
				const result = await execute().catch(() => ({ code: 'unavailable' as const }));
				pending.delete(seat);
				if (valid()) sender.reply(request, result);
			})
			.catch(() => {
				pending.delete(seat);
			});
	}

	return {
		submit,
		close,
		get saving() {
			return saving;
		},
		cancel(session: string) {
			for (const entry of pending.values())
				if (entry.sender.session === session) entry.controller.abort();
		},
		drain: () => tail
	};
}
