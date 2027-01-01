import { defineRoom, defineServer } from '@colyseus/core';
import { monitor } from '@colyseus/monitor';
import { playground } from '@colyseus/playground';
import { LobbyRoom } from 'colyseus';
import { createRequire } from 'node:module';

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

export default defineServer({
	transport: new WebSocketTransport(),
	rooms: {
		lobby: defineRoom(LobbyRoom),
		my_room: defineRoom(CommandRoom),
		private_room: defineRoom(PrivateCommandRoom).filterBy(['privateRoomId']).enableRealtimeListing()
	},

	express: (app) => {
		if (process.env.NODE_ENV === 'production') return;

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

		app.use('/', playground());
		app.use('/monitor', monitor());
	}
});
