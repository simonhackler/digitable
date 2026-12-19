import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../packages/game-server/package.json', import.meta.url));
const { CommandRoom } = require('./src/rooms/command-room.ts');
const { Server } = require('@colyseus/core');
const requireCore = createRequire(require.resolve('@colyseus/core/package.json'));
const { WebSocketTransport } = requireCore('@colyseus/ws-transport');
const http = createServer();
const server = new Server({ transport: new WebSocketTransport({ server: http }), greet: false });
server.define('my_room', CommandRoom);
await server.listen(0, '127.0.0.1');
const address = http.address();
if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
console.log(`COMMAND_SERVER=http://127.0.0.1:${address.port}`);
