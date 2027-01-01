import config from '@colyseus/tools';
import { playground } from '@colyseus/playground';
import { LobbyRoom, matchMaker, ServerError } from 'colyseus';
import { activeMatches, expireMatches } from '@svg-table/db/rules';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Import your Room files
 */
import { CommandRoom } from './rooms/command-room';
import { PrivateCommandRoom } from './rooms/private-command-room';

const requireFromHere = createRequire(import.meta.url);
const requireFromColyseusCore = createRequire(
	requireFromHere.resolve('@colyseus/core/package.json')
);
// Bun can install a second @colyseus/core peer for ws-transport; load it from core's context.
const { WebSocketTransport } = requireFromColyseusCore(
	'@colyseus/ws-transport'
) as typeof import('@colyseus/ws-transport');

// Retry failed rooms one at a time without holding up freeform matchmaking.
async function restoreMatches() {
	await matchMaker.onReady;
	let pending: Awaited<ReturnType<typeof activeMatches>> | undefined;
	for (const wait of [0, 1000, 5000, 15000]) {
		if (wait) await delay(wait);
		pending ??= await activeMatches().catch((): undefined => undefined);
		if (!pending) continue;
		const failed: typeof pending = [];
		for (const { roomId, ...options } of pending) {
			if (matchMaker.getLocalRoomById(roomId)) continue;
			try {
				await matchMaker.handleCreateRoom(
					'private_room',
					{ ...options, recover: true },
					undefined,
					roomId
				);
			} catch (error) {
				if (error instanceof ServerError && error.code === 410) continue;
				failed.push({ roomId, ...options });
			}
		}
		if (!failed.length) return;
		pending = failed;
	}
	console.error('Rules recovery incomplete', { failed: pending?.length });
}

async function sweepMatches() {
	try {
		for (const { roomId, fence } of await expireMatches()) {
			const room = matchMaker.getLocalRoomById(roomId);
			if (room instanceof PrivateCommandRoom) room.expire(fence);
		}
	} catch {
		console.error('Rules match cleanup unavailable');
	} finally {
		setTimeout(sweepMatches, 60_000).unref();
	}
}

export default config({
	initializeTransport: (options) => {
		return new WebSocketTransport(options);
	},

	initializeGameServer: (gameServer) => {
		/**
		 * Define your room handlers:
		 */
		gameServer.define('lobby', LobbyRoom);
		gameServer.define('my_room', CommandRoom);
		gameServer
			.define('private_room', PrivateCommandRoom)
			.filterBy(['privateRoomId'])
			.enableRealtimeListing();
	},

	initializeExpress: (app) => {
		app.use((req, res, next) => {
			const allowedOrigins = [process.env.WEB_ORIGIN, process.env.SECOND_WEB_ORIGIN].filter(
				Boolean
			);
			const origin = req.headers.origin;

			if (origin && allowedOrigins.includes(origin)) {
				res.setHeader('Access-Control-Allow-Origin', origin);
				res.setHeader('Vary', 'Origin');
			}

			res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
			res.setHeader(
				'Access-Control-Allow-Headers',
				req.headers['access-control-request-headers'] || 'Content-Type'
			);

			if (req.method === 'OPTIONS') {
				res.sendStatus(204);
				return;
			}

			next();
		});

		/**
		 * Bind your custom express routes here:
		 * Read more: https://expressjs.com/en/starter/basic-routing.html
		 */
		app.get('/hello_world', (_req, res) => {
			res.send("It's time to kick ass and chew bubblegum!");
		});

		/**
		 * Use @colyseus/playground
		 * (It is not recommended to expose this route in a production environment)
		 */
		if (process.env.NODE_ENV !== 'production') {
			app.use('/', playground());
		}
	},

	beforeListen: () => {
		if (process.env.RULES_ENABLED === '1') {
			void sweepMatches();
			void restoreMatches();
		}
	}
});
