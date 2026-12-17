import { type Client, Room, logger } from '@colyseus/core';

import {
	BoardGameRoomState,
	Component,
	Flippable,
	Player,
	Stack,
	type InitGamePayload
} from './schema/MyRoomState';
import {
	applyPlacement,
	clearNodeParent,
	createPositionNode,
	initializeGameState,
	isFiniteCoordinate,
	normalizeRotation,
	setNodeParent,
	resolvePlacementParentId,
	targetCanAcceptChild,
	validateGameInitializationPayload
} from './layout-state';
import { Command, Dispatcher } from '../command';
import { randomUUID } from 'crypto';
import { StrokeCreateCommand, StrokeDeleteCommand } from './stroke-commands';

type CommandRoomOptions<Metadata = Record<string, unknown>, Auth = unknown> = {
	state: BoardGameRoomState;
	metadata: Metadata;
	client: Client<{ auth: Auth }>;
};

export class CommandRoom<Metadata = Record<string, unknown>, Auth = unknown> extends Room<
	CommandRoomOptions<Metadata, Auth>
> {
	dispatcher = new Dispatcher(this);
	roomCommands = new Map<string, new () => Command<CommandRoom, unknown>>([
		['ready', ReadyCommand],
		['flip', FlipCommand],
		['init', InitCommand],
		['move', MoveCommand],
		['moveend', MoveEndCommand],
		['draw', DrawCommand],
		['play', PlayCommand],
		['stack', StackCommand],
		['shuffle', ShuffleCommand],
		['strokeCreate', StrokeCreateCommand],
		['strokeDelete', StrokeDeleteCommand]
	]);

	onCreate(_options?: unknown) {
		logger.info('CommandRoom created');
		// Local tables have no playtest metadata. Keep them out of the
		// lobby's initial query as well as its realtime updates.
		if (this.roomName === 'my_room') void this.setMatchmaking({ unlisted: true });
		this.state = new BoardGameRoomState();
		this.state.phase = 'playing';
		this.onMessage('cmd', (client, message) => {
			if (
				!this.state.players.has(client.sessionId) ||
				!message ||
				typeof message.commandType !== 'string' ||
				!message.payload ||
				typeof message.payload !== 'object' ||
				Array.isArray(message.payload)
			)
				return;
			logger.info(`Received command: ${message.commandType} from ${client.sessionId}`);
			const CommandClass = this.roomCommands.get(message.commandType);
			if (CommandClass) {
				const command = new CommandClass();
				this.dispatcher.dispatch(command, { ...message.payload, sessionId: client.sessionId });
			}
		});
	}

	onJoin(client: Client, _options: unknown, _auth?: unknown) {
		logger.info('Client joined:', client.sessionId);
		this.dispatcher.dispatch(new OnJoinCommand(), {
			sessionId: client.sessionId,
			name: playerNameFromAuth(client.auth),
			userId: playerUserIdFromAuth(client.auth)
		});
	}

	onLeave(client: Client) {
		this.removePlayer(client.sessionId);
	}

	onDispose() {
		this.dispatcher.stop();
	}

	protected removePlayer(sessionId: string) {
		for (const component of this.state.components.values()) {
			if (component.owner !== sessionId) continue;
			component.owner = '';
			const position = this.state.positions.get(component.id);
			if (position) position.visible = true;
			if (this.state.players.get(sessionId)?.hand.has(component.id)) {
				const flip = this.state.flippable.get(component.id);
				if (flip) flip.isFaceUp = false;
			}
		}
		this.state.players.delete(sessionId);
		void this.onLobbyChanged();
	}

	protected releaseDragLocks(sessionId: string) {
		const hand = this.state.players.get(sessionId)?.hand;
		for (const component of this.state.components.values()) {
			if (component.owner === sessionId && !hand?.has(component.id)) component.owner = '';
		}
	}

	async onLobbyChanged() {}

	async tryStartGame() {
		if (this.state.phase !== 'lobby') return;

		const players = Array.from(this.state.players.values());
		const hasEnoughPlayers = players.length >= this.state.minPlayers;
		const allReady = players.length > 0 && players.every((player) => player.ready);
		if (!hasEnoughPlayers || !allReady) return;

		this.state.phase = 'playing';
		await this.onLobbyChanged();
	}
}

function playerNameFromAuth(auth: unknown) {
	if (!auth || typeof auth !== 'object' || !('name' in auth)) return 'Player';

	const name = String(auth.name).trim().replace(/\s+/g, ' ').slice(0, 80);
	return name || 'Player';
}

function playerUserIdFromAuth(auth: unknown) {
	if (!auth || typeof auth !== 'object' || !('userId' in auth)) return '';

	return String(auth.userId);
}

function getValidComponent(
	state: BoardGameRoomState,
	componentId: string,
	sessionId: string,
	allowOwned: boolean = true
) {
	const component = state.components.get(componentId);
	if (!component) {
		console.error('Invalid card id:', componentId);
		return null;
	}
	if (!allowOwned && component.owner !== '' && component.owner !== sessionId) {
		console.warn(`Component ${componentId} is currently owned by another player.`);
		return null;
	}
	// Stack contents can only be manipulated through their containing stack.
	for (const stack of state.stacks.values()) {
		if (stack.componentIds.includes(componentId)) return null;
	}
	return component;
}

export class OnJoinCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		name: string;
		userId: string;
	}
> {
	execute({ sessionId, name, userId } = this.payload) {
		if (this.state.players.has(sessionId)) return;
		const player = new Player(sessionId, name, userId);
		this.state.players.set(sessionId, player);
		void this.room.onLobbyChanged();
	}
}

export class ReadyCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
	}
> {
	execute(payload: this['payload']) {
		const player = this.state.players.get(payload.sessionId);
		if (!player) return;

		player.ready = !player.ready;
		return this.room.tryStartGame();
	}

	validate(payload: this['payload']) {
		if (this.state.phase !== 'lobby') return false;
		return this.state.players.has(payload.sessionId);
	}
}

export class FlipCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		componentId: string;
		isFaceUp: boolean;
	}
> {
	execute(payload: this['payload']) {
		const component = this.state.flippable.get(payload.componentId);
		component.isFaceUp = payload.isFaceUp;
	}

	validate(payload: this['payload']) {
		const component = getValidComponent(this.state, payload.componentId, payload.sessionId, false);
		if (!component) return false;
		return this.state.flippable.has(component.id);
	}
}

export class InitCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
	} & InitGamePayload
> {
	execute(payload: this['payload']) {
		initializeGameState(this.state, payload, randomUUID);
	}

	validate(_payload: this['payload']) {
		if (this.state.phase !== 'playing') {
			console.warn('Game is still in lobby');
			return false;
		}
		if (this.state.components.size !== 0 || this.state.positions.size !== 0) {
			console.warn('Game already initialized');
			return false;
		}
		return validateGameInitializationPayload(_payload);
	}
}

export class MoveCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		componentId: string;
		x: number;
		y: number;
		rotation?: number;
		targetNodeId?: string;
	}
> {
	execute(payload: this['payload']) {
		applyPlacement(
			this.state,
			payload.componentId,
			payload.x,
			payload.y,
			payload.targetNodeId,
			false,
			payload.rotation
		);

		const component = this.state.components.get(payload.componentId);
		component.owner = payload.sessionId;
	}

	validate(payload: this['payload']) {
		const component = getValidComponent(this.state, payload.componentId, payload.sessionId, false);
		if (!component) return false;
		if (!isFiniteCoordinate(payload.x) || !isFiniteCoordinate(payload.y)) return false;
		if (payload.rotation !== undefined && !isFiniteCoordinate(payload.rotation)) return false;
		const position = this.state.positions.get(component.id);
		if (!position || position.locked) return false;
		if (payload.targetNodeId === undefined) return true;
		if (typeof payload.targetNodeId !== 'string') return false;
		return targetCanAcceptChild(this.state, component.id, payload.targetNodeId);
	}
}

export class MoveEndCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		cardId: string;
		x: number;
		y: number;
		rotation?: number;
		targetNodeId?: string;
	}
> {
	execute(payload: this['payload']) {
		applyPlacement(
			this.state,
			payload.cardId,
			payload.x,
			payload.y,
			payload.targetNodeId,
			true,
			payload.rotation
		);
		const component = this.state.components.get(payload.cardId);
		component.owner = '';
		console.log(`Card ${payload.cardId} move ended at (${payload.x}, ${payload.y})`);
	}

	validate(payload: this['payload']) {
		const card = getValidComponent(this.state, payload.cardId, payload.sessionId, true);
		if (!card) return false;
		const position = this.state.positions.get(payload.cardId);
		if (!position || position.locked) return false;
		const pureRotation =
			card.owner === '' &&
			payload.rotation !== undefined &&
			payload.x === position.x &&
			payload.y === position.y;
		if (card.owner !== payload.sessionId && !pureRotation) {
			console.warn(`Card ${payload.cardId} moveend ignored; not owned by player.`);
			return false;
		}
		if (!isFiniteCoordinate(payload.x) || !isFiniteCoordinate(payload.y)) return false;
		if (payload.rotation !== undefined && !isFiniteCoordinate(payload.rotation)) return false;
		if (payload.targetNodeId !== undefined && typeof payload.targetNodeId !== 'string')
			return false;
		const parentId = resolvePlacementParentId(this.state, payload.targetNodeId);
		if (parentId && !targetCanAcceptChild(this.state, payload.cardId, parentId)) return false;
		return true;
	}
}

export class DrawCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		cardId: string;
	}
> {
	execute(payload: this['payload']) {
		const player = this.state.players.get(payload.sessionId);
		let cardId = payload.cardId;
		const stack = this.state.stacks.get(payload.cardId);
		const stackPosition = this.state.positions.get(payload.cardId);
		if (stack) {
			const stackParentId = stackPosition?.parentId ?? '';
			const flippable = this.state.flippable.get(payload.cardId);
			if (flippable.isFaceUp) {
				cardId = stack.componentIds.splice(0, 1)[0];
			} else {
				cardId = stack.componentIds.splice(stack.componentIds.length - 1, 1)[0];
			}
			if (stack.componentIds.length <= 1) {
				const remainingId = stack.componentIds[0];
				if (remainingId) {
					const remainingPosition = this.state.positions.get(remainingId);
					if (remainingPosition && stackPosition) {
						remainingPosition.x = stackPosition.x;
						remainingPosition.y = stackPosition.y;
						remainingPosition.rotation = stackPosition.rotation;
						remainingPosition.visible = true;
						setNodeParent(this.state, remainingId, stackParentId);
					}
					const stackFlip = this.state.flippable.get(payload.cardId);
					const remainingFlip = this.state.flippable.get(remainingId);
					if (stackFlip && remainingFlip) {
						remainingFlip.isFaceUp = stackFlip.isFaceUp;
					}
				}
				this.state.stacks.delete(payload.cardId);
				this.state.positions.delete(payload.cardId);
				this.state.flippable.delete(payload.cardId);
				this.state.components.delete(payload.cardId);
			}
		} else {
			clearNodeParent(this.state, cardId);
		}
		const flippable = this.state.flippable.get(cardId);
		flippable.isFaceUp = true;

		player.hand.add(cardId);
		const cardComponent = this.state.components.get(cardId);
		cardComponent.owner = payload.sessionId;
		const drawnCardPosition = this.state.positions.get(cardId);
		if (drawnCardPosition) {
			drawnCardPosition.rotation = 0;
			drawnCardPosition.visible = false;
		}
		clearNodeParent(this.state, cardId);
	}

	validate(payload: this['payload']) {
		const card = getValidComponent(this.state, payload.cardId, payload.sessionId, false);
		if (!card) return false;
		const position = this.state.positions.get(card.id);
		if (!position || !position.visible || position.locked || !this.state.flippable.has(card.id))
			return false;
		const stack = this.state.stacks.get(card.id);
		if (card.type === 'stack' && (!stack || stack.componentIds.length === 0)) return false;

		const player = this.state.players.get(payload.sessionId);
		if (!player) {
			console.error('Player not found:', payload.sessionId);
			return false;
		}
		return true;
	}
}

export class PlayCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		cardId: string;
		x: number;
		y: number;
		rotation?: number;
		targetNodeId?: string;
	}
> {
	execute(payload: this['payload']) {
		const player = this.state.players.get(payload.sessionId);
		player.hand.delete(payload.cardId);

		applyPlacement(
			this.state,
			payload.cardId,
			payload.x,
			payload.y,
			payload.targetNodeId,
			true,
			payload.rotation
		);
		const position = this.state.positions.get(payload.cardId);
		position.visible = true;

		const component = this.state.components.get(payload.cardId);
		component.owner = '';
	}

	validate(payload: this['payload']) {
		const card = getValidComponent(this.state, payload.cardId, payload.sessionId, true);
		if (!card) return false;

		const player = this.state.players.get(payload.sessionId);
		if (!player) {
			console.error('Player not found:', payload.sessionId);
			return false;
		}

		if (!player.hand.has(payload.cardId)) {
			console.warn(`Card ${payload.cardId} is not in player's hand`);
			return false;
		}
		if (!isFiniteCoordinate(payload.x) || !isFiniteCoordinate(payload.y)) return false;
		if (payload.rotation !== undefined && !isFiniteCoordinate(payload.rotation)) return false;
		const position = this.state.positions.get(payload.cardId);
		if (!position || position.locked) return false;
		if (payload.targetNodeId !== undefined && typeof payload.targetNodeId !== 'string')
			return false;
		const parentId = resolvePlacementParentId(this.state, payload.targetNodeId);
		if (parentId && !targetCanAcceptChild(this.state, payload.cardId, parentId)) return false;
		return true;
	}
}

export class StackCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		sourceId: string;
		targetId: string;
		x: number;
		y: number;
	}
> {
	execute(payload: this['payload']) {
		const sourceComponent = this.state.components.get(payload.sourceId);
		const targetComponent = this.state.components.get(payload.targetId);
		if (!sourceComponent || !targetComponent) return;

		const player = this.state.players.get(payload.sessionId);
		if (player && player.hand.has(payload.sourceId)) {
			player.hand.delete(payload.sourceId);
		}

		const sourcePosition = this.state.positions.get(payload.sourceId);
		const targetPosition = this.state.positions.get(payload.targetId);
		const sourceFlippable = this.state.flippable.get(payload.sourceId);
		const sourceFaceUp = sourceFlippable?.isFaceUp ?? false;

		const targetStack = this.state.stacks.get(payload.targetId);
		if (targetStack) {
			const targetFlippable = this.state.flippable.get(payload.targetId);
			const targetFaceUp = targetFlippable?.isFaceUp ?? sourceFaceUp;
			if (sourceFlippable) {
				sourceFlippable.isFaceUp = targetFaceUp;
			}
			if (targetFaceUp) {
				targetStack.componentIds.unshift(payload.sourceId);
			} else {
				targetStack.componentIds.push(payload.sourceId);
			}
			if (sourcePosition) {
				sourcePosition.visible = false;
				clearNodeParent(this.state, payload.sourceId);
			}
			sourceComponent.owner = '';
			return;
		}

		const stackId = randomUUID();
		const componentName =
			sourceComponent.componentName === targetComponent.componentName
				? sourceComponent.componentName
				: '';
		const targetParentId = targetPosition?.parentId ?? '';
		const stackComponent = new Component(stackId, '', 'stack', componentName);
		const stackPosition = createPositionNode(
			stackId,
			'stack',
			targetPosition?.x ?? payload.x,
			targetPosition?.y ?? payload.y,
			true,
			targetParentId
		);
		stackPosition.rotation = normalizeRotation(targetPosition?.rotation ?? 0);
		const stackFlippable = new Flippable(sourceFaceUp);
		const stack = new Stack(
			sourceFaceUp ? [payload.sourceId, payload.targetId] : [payload.targetId, payload.sourceId]
		);

		this.state.components.set(stackId, stackComponent);
		this.state.positions.set(stackId, stackPosition);
		this.state.flippable.set(stackId, stackFlippable);
		this.state.stacks.set(stackId, stack);

		if (sourcePosition) {
			sourcePosition.visible = false;
			clearNodeParent(this.state, payload.sourceId);
		}
		if (targetPosition) {
			targetPosition.visible = false;
			clearNodeParent(this.state, payload.targetId);
		}
		sourceComponent.owner = '';
		targetComponent.owner = '';
	}

	validate(payload: this['payload']) {
		if (payload.sourceId === payload.targetId) return false;

		const source = getValidComponent(this.state, payload.sourceId, payload.sessionId, false);
		const target = getValidComponent(this.state, payload.targetId, payload.sessionId, false);
		if (!source || !target) return false;
		if (source.type !== 'card') return false;
		const sourcePosition = this.state.positions.get(payload.sourceId);
		const targetPosition = this.state.positions.get(payload.targetId);
		if (!sourcePosition || !targetPosition || sourcePosition.locked || targetPosition.locked)
			return false;

		const player = this.state.players.get(payload.sessionId);
		if (!player) {
			console.error('Player not found:', payload.sessionId);
			return false;
		}

		const sourceFlip = this.state.flippable.get(payload.sourceId);
		const targetFlip = this.state.flippable.get(payload.targetId);

		if (player.hand.has(payload.targetId)) {
			console.warn(`Cannot stack onto card ${payload.targetId} in hand`);
			return false;
		}

		const targetStack = this.state.stacks.get(payload.targetId);
		if (!targetStack && sourceFlip && targetFlip && sourceFlip.isFaceUp !== targetFlip.isFaceUp) {
			console.warn(`Cannot stack ${payload.sourceId} onto ${payload.targetId}: face mismatch`);
			return false;
		}

		if (targetStack && targetStack.componentIds.includes(payload.sourceId)) {
			console.warn(`Card ${payload.sourceId} is already in stack ${payload.targetId}`);
			return false;
		}
		return true;
	}
}

export class ShuffleCommand extends Command<
	CommandRoom,
	{
		sessionId: string;
		stackId: string;
	}
> {
	execute(payload: this['payload']) {
		const stack = this.state.stacks.get(payload.stackId);
		if (!stack) return;

		const ids = stack.componentIds;
		for (let i = ids.length - 1; i > 0; i -= 1) {
			const j = Math.floor(Math.random() * (i + 1));
			const temp = ids[i];
			ids[i] = ids[j];
			ids[j] = temp;
		}
	}

	validate(payload: this['payload']) {
		const component = getValidComponent(this.state, payload.stackId, payload.sessionId, true);
		if (!component) return false;
		if (component.type !== 'stack') return false;

		const stack = this.state.stacks.get(payload.stackId);
		if (!stack) return false;
		if (stack.componentIds.length < 2) return false;
		return true;
	}
}
