import { Encoder, StateView } from '@colyseus/schema';
import type { Execution, RulesRuntime, Submission, TableGameState } from '@digitable/rules-runtime';
import type { PlayAction, TableState } from '@svg-table/table';
import type { RulesChoice, RulesRequest, RulesSetup } from '@svg-table/table/rules';
import { opaqueId, presentation } from './presentation';
import { syncList } from './project-table';
import { BoardGameRoomState, Seat } from './schema/MyRoomState';

type Action = Execution['seats'][string]['actions'][number];
type Offer = { id: string; issued: number; action: Action; visible: string };
type Choice = Submission & { id: string; session: string };
type Snapshot = {
	execution: Execution;
	project: ReturnType<typeof presentation>;
	offers: Map<string, Map<string, Offer>>;
};

export function isRequest(value: unknown): value is RulesRequest {
	return (
		!!value &&
		typeof value === 'object' &&
		Object.keys(value).length === 2 &&
		'id' in value &&
		typeof value.id === 'string' &&
		/^[a-f0-9]{32}$/.test(value.id) &&
		'revision' in value &&
		typeof value.revision === 'number' &&
		Number.isSafeInteger(value.revision) &&
		value.revision >= 0
	);
}

function isPlay(value: unknown): value is PlayAction {
	return (
		!!value &&
		typeof value === 'object' &&
		'type' in value &&
		value.type === 'play' &&
		'cardId' in value &&
		typeof value.cardId === 'string' &&
		'targetNodeId' in value &&
		typeof value.targetNodeId === 'string'
	);
}

function describe(
	{ move, args, label }: Action,
	known: Map<string, string>,
	room: BoardGameRoomState,
	restricted: Set<string>
): RulesChoice {
	const id = opaqueId();
	if (!args.length) return { id, type: 'button', label: label || move };
	const option = args[0];
	if (
		args.length === 1 &&
		option &&
		typeof option === 'object' &&
		'type' in option &&
		option.type === 'select' &&
		'label' in option &&
		typeof option.label === 'string' &&
		'cardIds' in option &&
		Array.isArray(option.cardIds)
	) {
		const cardIds = option.cardIds.map((key: string) => {
			const alias = known.get(key);
			if (!alias) throw new Error('Unknown selection');
			return alias;
		});
		return {
			id,
			type: 'button',
			label: label ? `${label} · ${option.label}` : option.label,
			cardIds
		};
	}
	if (args.length === 1 && isPlay(option)) {
		const cardId = known.get(option.cardId);
		const targetNodeId = option.targetNodeId;
		if (cardId && room.positions.has(targetNodeId) && !restricted.has(targetNodeId))
			return { id, type: 'play', cardId, targetNodeId };
	}
	throw new Error('Unsupported legal action');
}

// Index only unambiguous actions. Labels and projected aliases are checked
// separately: a legal move with a different visible choice needs a new ID.
function unique(actions: Iterable<Action>) {
	const index = new Map<string, Action | null>();
	for (const action of actions) {
		const key = identity(action);
		index.set(key, index.has(key) ? null : action);
	}
	return index;
}

function identity(action: Action) {
	return JSON.stringify([action.move, action.args], (_, value) =>
		value && typeof value === 'object' && !Array.isArray(value)
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, value[key]])
				)
			: value
	);
}

function choices(
	actions: Action[],
	previous: Map<string, Offer> | undefined,
	revision: number,
	consumed: string | undefined,
	render: (action: Action) => RulesChoice
) {
	const offers = new Map<string, Offer>();
	const old = [...(previous?.values() ?? [])];
	const prior = unique(old.map((o) => o.action));
	const current = unique(actions);
	const byAction = new Map(old.map((o) => [o.action, o]));
	const list = actions.map((action) => {
		const choice = render(action);
		const visible = JSON.stringify({ ...choice, id: '' });
		const key = identity(action);
		const candidate = prior.get(key);
		const last = candidate && byAction.get(candidate);
		const retain =
			last &&
			last.id !== consumed &&
			last.action.ignoreStaleStateID &&
			action.ignoreStaleStateID &&
			current.get(key) &&
			last.visible === visible;
		if (retain) choice.id = last.id;
		offers.set(choice.id, {
			id: choice.id,
			issued: retain ? last.issued : revision,
			action,
			visible
		});
		return choice;
	});
	return { offers, json: JSON.stringify(list) };
}

// A concealed pile has anonymous slots. Recognize a single draw before
// projection loses the link between the two representations.
function animation(previous: Snapshot, table: TableState, move: Choice) {
	const before = previous.execution.checkpoint.state.G.table.nodes;
	const [option] = move.action.args;
	const hand = new Set(
		Object.values(table.nodes).flatMap((node) =>
			node.hand?.owner === move.seat ? (node.container?.children ?? []) : []
		)
	);
	const drawn = [...previous.project.piles.keys()].flatMap((from) => {
		const stack = before[from];
		const ids = stack.container?.children ?? [];
		if (
			stack.visible === false ||
			ids.length !== (table.nodes[from]?.container?.children.length ?? 0) + 1
		)
			return [];
		const card = ids.find((id) => hand.has(id));
		return card ? [{ from, card }] : [];
	});
	return {
		play: isPlay(option) ? option.cardId : undefined,
		draw: drawn.length === 1 ? drawn[0] : undefined
	};
}

function applySeat(
	room: BoardGameRoomState,
	view: StateView,
	fields: Partial<Seat> & { seat: string },
	hand: string[],
	restricted: Set<string>,
	exposed: Set<string>,
	backs: Set<string>
) {
	const record = room.seats.get(fields.seat) ?? new Seat();
	if (!room.seats.has(fields.seat)) {
		room.seats.set(fields.seat, record);
		view.add(record);
	}
	Object.assign(record, fields);
	syncList(record.hand, hand);
	for (const map of [room.components, room.positions, room.flippable, room.faces, room.backs]) {
		for (const [id, item] of map) {
			const allowed =
				map === room.faces
					? exposed.has(id)
					: map === room.backs
						? backs.has(id)
						: !restricted.has(id);
			if (allowed && !view.has(item)) view.add(item);
			if (!allowed && view.has(item)) view.remove(item);
		}
	}
}

const MiB = 1024 * 1024;
let scratch: Uint8Array | undefined;

// Build once off the live graph. The same scalar/list writes are used for
// the bounded encoding rehearsal and for the synchronous live diff.
export function prepare(
	setup: RulesSetup,
	execution: Execution,
	previous?: Snapshot,
	move?: Choice
) {
	const { state } = execution.checkpoint;
	const { G, ctx } = state;
	const project = presentation(setup, G.table, previous?.project);
	const room = new BoardGameRoomState();
	const encoder = new Encoder(room);
	const hands = project.apply(room);
	const hint = move && previous && animation(previous, G.table, move);
	const offers: Snapshot['offers'] = new Map();
	const writes = new Map<string, (room: BoardGameRoomState, view: StateView) => void>();
	const offset = encoder.encodeAll().byteLength;
	let total = 0;
	for (const [seat, { policy, actions }] of Object.entries(execution.seats)) {
		const reveal = new Set(policy.faceUp);
		const hidden = new Set(policy.hidden);
		const known = new Map<string, string>();
		const exposed = new Set<string>();
		const restricted = new Set<string>();
		for (const [id, { alias, hand }] of project.cards) {
			if (hand !== undefined && hand !== seat) {
				restricted.add(alias);
				continue;
			}
			known.set(id, alias);
			if (!hidden.has(id) && (hand === seat || reveal.has(id) || G.table.nodes[id].faceUp))
				exposed.add(alias);
		}
		const backs = new Set<string>();
		for (const [id, component] of room.components) {
			if (!restricted.has(id) && component.backId) backs.add(component.backId);
		}
		const next = choices(actions, previous?.offers.get(seat), state._stateID, move?.id, (action) =>
			describe(action, known, room, restricted)
		);
		offers.set(seat, next.offers);
		const played = hint?.play && move?.seat !== seat && known.get(hint.play);
		const playedCard = played && room.positions.get(played)?.visible ? played : '';
		const fields = {
			seat,
			playedCard,
			playedBy: playedCard && move ? move.session : '',
			drawnFrom: hint?.draw?.from ?? '',
			drawnBy: hint?.draw && move ? move.session : '',
			drawnCard: hint?.draw && move?.seat === seat ? (known.get(hint.draw.card) ?? '') : '',
			status: policy.status,
			phase: ctx.phase ?? '',
			stage: ctx.activePlayers?.[seat] ?? '',
			active: ctx.activePlayers
				? Object.hasOwn(ctx.activePlayers, seat)
				: ctx.currentPlayer === seat,
			turn: ctx.turn,
			finished: ctx.gameover !== undefined,
			revision: state._stateID,
			choices: next.json
		};
		const hand = [...(hands.get(seat) ?? [])];
		const write = (target: BoardGameRoomState, view: StateView) =>
			applySeat(target, view, fields, hand, restricted, exposed, backs);
		writes.set(seat, write);
		// Check expansion before asking the encoder to allocate for repeated faces.
		let art = 0;
		for (const id of exposed) art += room.faces.get(id)!.url.length;
		for (const id of backs) art += room.backs.get(id)!.url.length;
		if (art > 8 * MiB) throw new Error('Artwork budget exceeded');
		const view = new StateView();
		write(room, view);
		encoder.sharedBuffer = scratch ??= new Uint8Array(8 * MiB);
		// Reserve room for bounded roster, transport and growing reference IDs.
		const bytes = encoder.encodeAllView(view, offset, { offset }).byteLength + 65536;
		total += bytes;
		if (bytes > 8 * MiB || total > 32 * MiB) throw new Error('Projection budget exceeded');
	}
	return {
		execution,
		project,
		offers,
		apply(target: BoardGameRoomState, views: Map<string, StateView>) {
			project.apply(target);
			for (const [seat, write] of writes) {
				const view = views.get(seat) ?? new StateView();
				write(target, view);
				views.set(seat, view);
			}
		}
	};
}

export function projection(setup: RulesSetup, room: BoardGameRoomState) {
	const views = new Map<string, StateView>();
	let committed: ReturnType<typeof prepare>;
	return {
		views,
		get execution() {
			return committed.execution;
		},
		resolve(seat: string, request: RulesRequest, session: string): Choice | undefined {
			const offer = committed.offers.get(seat)?.get(request.id);
			if (
				!offer ||
				request.revision < offer.issued ||
				request.revision > committed.execution.checkpoint.state._stateID
			)
				return;
			const { move, args } = offer.action;
			return { ...request, seat, session, action: { move, args } };
		},
		stage(next: Execution, move?: Choice) {
			const plan = prepare(setup, next, committed, move);
			return () => {
				plan.apply(room, views);
				committed = plan;
			};
		}
	};
}

// The editor worker remains synchronous; only the hosted caller awaits I/O.
export function register<G extends TableGameState>(runtime: RulesRuntime<G>) {
	return (setup: RulesSetup, numPlayers: number, room: BoardGameRoomState) => {
		const match = projection(setup, room);
		let current = runtime.initialize({ table: setup.table, numPlayers, seed: opaqueId() });
		match.stage(current)();
		function submit(seat: string, request: unknown, session: string) {
			if (!isRequest(request)) return false;
			const choice = match.resolve(seat, request, session);
			if (!choice) return false;
			const next = runtime.move(current.checkpoint, choice);
			if (!next || next.checkpoint.state._stateID !== current.checkpoint.state._stateID + 1)
				return false;
			match.stage(next, choice)();
			current = next;
			return true;
		}
		return { views: match.views, submit };
	};
}
