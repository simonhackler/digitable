import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '../packages/game-server/node_modules/@colyseus/sdk/build/index.mjs';
import type { BoardGameRoomState } from '../packages/game-server/src/rooms/schema/MyRoomState';

let server: ChildProcess;
let endpoint: string;

test.beforeAll(async () => {
	const root = fileURLToPath(new URL('../packages/game-server/', import.meta.url));
	server = spawn(
		'bun',
		[
			'run',
			'tsx',
			'--tsconfig',
			'tsconfig.json',
			fileURLToPath(new URL('./helpers/command-server.ts', import.meta.url))
		],
		{ cwd: root }
	);
	endpoint = await new Promise<string>((resolve, reject) => {
		let output = '';
		const timeout = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 15000);
		server.stdout!.on('data', (chunk) => {
			output += chunk.toString();
			const match = output.match(/COMMAND_SERVER=(http:\/\/[^\s]+)/);
			if (match) {
				clearTimeout(timeout);
				resolve(match[1]);
			}
		});
		server.stderr!.on('data', (chunk) => {
			output += chunk.toString();
			process.stderr.write(chunk);
		});
		server.on('exit', () => {
			clearTimeout(timeout);
			reject(new Error(output));
		});
	});
});

test.afterAll(async () => {
	if (!server || server.exitCode !== null) return;
	await new Promise<void>((resolve) => {
		server.once('exit', () => resolve());
		server.kill('SIGTERM');
	});
});

const card = { id: 'card', type: 'card', componentIds: ['card'], x: 0, y: 0 };

for (const [name, invalid] of Object.entries({
	'colliding IDs': {
		tableItems: [{ id: 'card', type: 'stack', componentIds: ['card', 'other'], x: 0, y: 0 }]
	},
	'cyclic parents': {
		layoutNodes: [
			{ id: 'a', kind: 'group', parentId: 'b', x: 0, y: 0 },
			{ id: 'b', kind: 'group', parentId: 'a', x: 0, y: 0 }
		]
	},
	'invalid legacy stacks': { stacks: [{ componentIds: ['card', 'card'] }] }
})) {
	test(`rejects ${name} before initializing a playable table`, async () => {
		const room = await new Client(endpoint).create<BoardGameRoomState>('my_room');
		try {
			room.send('cmd', { commandType: 'init', payload: invalid });
			room.send('cmd', { commandType: 'init', payload: { tableItems: [card] } });
			await expect.poll(() => room.state.components?.get('card')?.type).toBe('card');
			expect(room.state.components.size).toBe(1);
			expect(room.state.positions.size).toBe(1);
			room.send('cmd', { commandType: 'draw', payload: { cardId: 'card' } });
			await expect
				.poll(() => Array.from(room.state.players.get(room.sessionId)!.hand.keys()))
				.toEqual(['card']);
		} finally {
			await room.leave();
		}
	});
}

test('draws only through the containing stack, keeping every card in one location', async () => {
	const room = await new Client(endpoint).create<BoardGameRoomState>('my_room');
	try {
		room.send('cmd', {
			commandType: 'init',
			payload: {
				tableItems: [{ id: 'stack', type: 'stack', componentIds: ['a', 'b', 'c'], x: 0, y: 0 }]
			}
		});
		await expect.poll(() => room.state.stacks?.size).toBe(1);
		room.send('cmd', { commandType: 'draw', payload: { cardId: 'a' } });
		room.send('cmd', { commandType: 'draw', payload: { cardId: 'stack' } });
		await expect
			.poll(() => Array.from(room.state.players.get(room.sessionId)!.hand.keys()))
			.toEqual(['c']);
		expect(Array.from(room.state.stacks.get('stack')!.componentIds)).toEqual(['a', 'b']);
		room.send('cmd', { commandType: 'draw', payload: { cardId: 'stack' } });
		await expect.poll(() => room.state.stacks.size).toBe(0);
		expect(room.state.positions.get('a')!.visible).toBe(true);
		expect(Array.from(room.state.players.get(room.sessionId)!.hand.keys())).toEqual(['c', 'b']);
	} finally {
		await room.leave();
	}
});

test('releases a departing player’s drag lock so another player can move the card', async () => {
	const first = await new Client(endpoint).create<BoardGameRoomState>('my_room');
	const second = await new Client(endpoint).joinById<BoardGameRoomState>(first.roomId);
	try {
		first.send('cmd', { commandType: 'init', payload: { tableItems: [card] } });
		await expect.poll(() => second.state.components?.size).toBe(1);
		first.send('cmd', { commandType: 'move', payload: { componentId: 'card', x: 10, y: 10 } });
		await expect.poll(() => second.state.components.get('card')!.owner).toBe(first.sessionId);
		await first.leave();
		await expect.poll(() => second.state.components.get('card')!.owner).toBe('');
		second.send('cmd', { commandType: 'move', payload: { componentId: 'card', x: 20, y: 20 } });
		await expect.poll(() => second.state.components.get('card')!.owner).toBe(second.sessionId);
		second.send('cmd', { commandType: 'moveend', payload: { cardId: 'card', x: 20, y: 20 } });
		await expect.poll(() => second.state.components.get('card')!.owner).toBe('');
	} finally {
		await second.leave();
	}
});
