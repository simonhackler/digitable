import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { SubductionBackend, syncRule } from '@automerge/automerge-repo-subduction';
import { Subduction } from '@automerge/automerge-repo-subduction/slim';
import { WebSocketListenerAdapter } from '@automerge/automerge-repo-subduction-network-websocket';
import { SQLiteStorageAdapter } from '@automerge/automerge-repo-subduction-storage-sqlite';
import { Pool } from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import type { AutomergeUrl } from '@automerge/automerge-repo';
import { exportHandler } from './export.js';

const port = Number(process.env.PORT ?? '3030');
const dataDir = process.env.AUTOMERGE_DATA_DIR ?? 'automerge-sync-data';
const origin = process.env.AUTOMERGE_SYNC_ORIGIN;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
if (!origin || !process.env.DATABASE_URL)
	throw new Error('Configure AUTOMERGE_SYNC_ORIGIN and DATABASE_URL.');

mkdirSync(dataDir, { recursive: true });
const identity = join(dataDir, 'server.key');
if (!existsSync(identity)) writeFileSync(identity, randomBytes(32), { flag: 'wx', mode: 0o600 });

const db = new Pool({
	connectionString: process.env.DATABASE_URL,
	connectionTimeoutMillis: 3000,
	query_timeout: 3000
});
async function authorized(session: string, project: string) {
	const result = await db.query(
		`SELECT 1 FROM session s JOIN project p ON p.id = $2
		 WHERE s.id = $1 AND s.expires_at > now() AND p.disabled_at IS NULL
		 AND (p.owner_id = s.user_id OR EXISTS (
		   SELECT 1 FROM project_member WHERE project_id = p.id AND user_id = s.user_id
		 ))`,
		[session, project]
	);
	return result.rowCount === 1;
}

type Connection = {
	socket: WebSocket;
	project: string;
	session: string;
	rule: ReturnType<typeof syncRule>;
};
const upgrades = new AsyncLocalStorage<Connection>();
const peers = new Map<string, Connection>();
const connections = new Set<Connection>();
const denied = syncRule({ access: false });
const sockets = new WebSocketServer({ noServer: true });
const listener = new WebSocketListenerAdapter(sockets, {
	audience: { serviceName: new URL(origin).host }
});
const filename = join(dataDir, 'repo.sqlite');
const backend = new SubductionBackend({
	storage: new SQLiteStorageAdapter(filename),
	signer: Subduction.createMemorySigner(readFileSync(identity)),
	syncPolicy(document, peer) {
		const connection = peers.get(peer);
		return connection && document.startsWith(connection.project) ? connection.rule : denied;
	},
	network: [
		{
			start(host) {
				listener.start({
					...host,
					async accept(transport, audience) {
						// Bind the verified handshake result to this exact upgraded socket.
						// Neither the project URL nor a peer ID supplied by the client grants access.
						const connection = upgrades.getStore();
						if (!connection) throw new Error('Missing authenticated WebSocket upgrade.');
						const peer = await host.accept(transport, audience);
						if (connection.socket.readyState !== WebSocket.OPEN) return peer;
						if (peers.has(peer)) {
							connection.socket.terminate();
							return peer;
						}
						peers.set(peer, connection);
						connection.socket.once('close', () => peers.delete(peer));
						return peer;
					}
				});
			},
			stop: () => listener.stop()
		}
	]
});

const server = createServer(
	exportHandler(filename, process.env.RULES_INTERNAL_TOKEN, async (project, user) => {
		const result = await db.query<{ history_url: AutomergeUrl }>(
			'SELECT history_url FROM project WHERE id = $1 AND owner_id = $2 AND disabled_at IS NULL',
			[project, user]
		);
		return result.rows[0]?.history_url;
	})
);
server.on('upgrade', (request, socket, head) => {
	socket.on('error', () => socket.destroy());
	const url = URL.parse(request.url ?? '/', 'http://localhost');
	const project = url?.searchParams.get('project');
	// Caddy overwrites this header with the session from Better Auth.
	const session = request.headers['x-sync-session'];
	const reject = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
	if (
		url?.pathname !== '/app/sync' ||
		request.headers.origin !== origin ||
		typeof session !== 'string' ||
		!project ||
		!/^[a-f0-9]{32}$/.test(project)
	)
		return reject();
	void authorized(session, project)
		.then((allowed) => {
			if (!allowed || stopping || socket.destroyed) return reject();
			sockets.handleUpgrade(request, socket, head, (webSocket) => {
				const rule = syncRule({ access: true, announce: false });
				const connection = { socket: webSocket, project, session, rule };
				// Include handshakes in progress when processing a revocation.
				connections.add(connection);
				webSocket.once('close', () => {
					rule.set({ access: false });
					connections.delete(connection);
				});
				upgrades.run(connection, () => sockets.emit('connection', webSocket, request));
			});
		})
		.catch(reject);
});

// Open documents retain a signal. Revoke that signal before closing the wire,
// including on logout, expired sessions and permission database failures.
function refresh(project?: string) {
	for (const connection of connections) {
		if (project && connection.project !== project) continue;
		void authorized(connection.session, connection.project)
			.catch(() => false)
			.then((allowed) => {
				if (allowed) return;
				connection.rule.set({ access: false });
				connection.socket.terminate();
			});
	}
}
const notifications = await db.connect();
notifications.on('notification', (event) => refresh(event.payload));
await notifications.query('LISTEN project_access');
const timer = setInterval(refresh, 15000);
let stopping = false;
server.listen(port, '127.0.0.1');

async function stop() {
	if (stopping) return;
	stopping = true;
	clearInterval(timer);
	sockets.close();
	server.close();
	notifications.release();
	await Promise.all([backend.close(), db.end()]);
}
notifications.on('error', () => {
	process.exitCode = 1;
	void stop();
});
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
