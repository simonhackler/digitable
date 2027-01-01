import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
	ImmutableString,
	Repo,
	encodeHeads,
	generateAutomergeUrl
} from '@automerge/automerge-repo';
import { SubductionBackend } from '@automerge/automerge-repo-subduction';
import { SQLiteStorageAdapter } from '@automerge/automerge-repo-subduction-storage-sqlite';
import {
	publicationDigest,
	publicationPin,
	resolvePublication,
	selectPin,
	SyncPending,
	verifyInventory,
	type ProjectCheckpoint,
	type ProjectDocument,
	type ProjectHistoryDocument
} from '@digitable/project';
import { publicationSnapshot } from '../../app/src/lib/collaboration/publication';
import { exportHandler } from '../src/export.js';

const projectId = 'ab'.repeat(16);
const checkpointId = `checkpoint-${'12'.repeat(32)}`;
const blankHash = 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262';

async function fixture(t: TestContext, hash = blankHash) {
	const dir = await mkdtemp(join(tmpdir(), 'digitable-export-'));
	const filename = join(dir, 'repo.sqlite');
	const backend = new SubductionBackend({
		storage: new SQLiteStorageAdapter(filename),
		mintDocumentId() {
			const id = crypto.getRandomValues(new Uint8Array(32));
			id.set(Buffer.from(projectId, 'hex'));
			return id;
		}
	});
	const repo = new Repo({ backend });
	t.after(async () => {
		await repo.shutdown();
		await rm(dir, { recursive: true, force: true });
	});
	const metadata = await repo.create({
		type: 'game-metadata',
		schemaVersion: 1,
		name: 'Eights',
		description: '',
		players: { min: 2, max: 4 },
		tags: [],
		extra: {}
	});
	const game = await repo.create({ type: 'text-file', schemaVersion: 1, content: 'deal(5)' });
	const asset = await repo.create({
		type: 'binary-file',
		schemaVersion: 1,
		content: new Uint8Array()
	});
	const unused = await repo.create({
		type: 'binary-file',
		schemaVersion: 1,
		content: new Uint8Array()
	});
	const feedback = await repo.create({
		type: 'text-file',
		schemaVersion: 1,
		content: 'Private feedback'
	});
	const data = await repo.create({
		type: 'component-data',
		schemaVersion: 1,
		columns: { c: { name: 'value' }, art: { name: 'face' } },
		columnOrder: ['c', 'art'],
		rows: { ace: { cells: { c: '1', art: '../assets/image.png' } } },
		rowOrder: ['ace']
	});
	const zero = { x: 0, y: 0 };
	const table = await repo.create({
		schemaVersion: 1,
		rootId: new ImmutableString('root'),
		resources: {},
		nodes: {
			root: {
				id: 'root',
				kind: 'svg',
				meta: { deleted: false },
				geometry: {},
				placement: { parent: null, order: 'p1:0/1' },
				extras: {},
				presentation: {},
				transform: {
					translation: zero,
					rotation: 0,
					scale: { x: 1, y: 1 },
					skew: zero,
					origin: zero
				}
			}
		}
	});
	const handles = { $metadata: metadata, game, asset, unused, feedback, data, table };
	const root = await repo.create<ProjectDocument>({
		type: 'digitable-project',
		schemaVersion: 2,
		components: { deck: { name: 'Playing' } },
		members: {
			$metadata: { url: metadata.url, path: 'game.json', kind: 'game-metadata' },
			game: { url: game.url, path: 'game.ts', kind: 'code-flow' },
			table: { url: table.url, path: 'setup/table.svg', kind: 'table-setup' },
			asset: { url: asset.url, path: 'assets/image.png', kind: 'asset', hash },
			unused: { url: unused.url, path: 'assets/unused.png', kind: 'asset', hash: blankHash },
			feedback: { url: feedback.url, path: 'feedback/notes.md', kind: 'feedback-markdown' },
			data: {
				url: data.url,
				path: 'components/Playing/data.csv',
				componentId: 'deck',
				kind: 'component-data'
			}
		}
	});
	const checkpoint: ProjectCheckpoint = {
		id: checkpointId,
		branchId: 'main',
		rootUrl: root.url,
		rootHeads: root.heads(),
		message: 'five cards',
		createdAt: 1,
		members: Object.fromEntries(
			Object.entries(handles).map(([id, handle]) => [
				id,
				{ ...root.doc()!.members[id], heads: handle.heads() }
			])
		)
	};
	const history = await repo.create<ProjectHistoryDocument>({
		type: 'digitable-project-history',
		schemaVersion: 2,
		checkedOutBranchId: 'main',
		branches: { main: { rootUrl: root.url, createdAt: 1, name: 'Main' } },
		checkpoints: { [checkpointId]: checkpoint },
		merges: {}
	});
	const pin = selectPin(projectId, history.url, history.doc()!, checkpointId);
	const expectedDigest = publicationDigest(pin);
	return { repo, root, filename, history, game, data, asset, checkpoint, pin, expectedDigest };
}

test('private export reads historical SQLite revisions and restores the structured snapshot', async (t) => {
	const { filename, game, data, asset, root, history, expectedDigest, pin } = await fixture(t);
	await game.change((doc) => {
		doc.content = 'deal(7)';
	});
	await data.change((doc) => {
		doc.rows.ace.cells.c = 'changed';
	});
	await asset.change((doc) => {
		doc.content = new Uint8Array([1]);
	});
	await root.change((doc) => {
		delete doc.members.asset;
	});
	let owner = 'owner';
	const server = createServer(
		exportHandler(filename, 'secret', async (id, user) =>
			user === owner && id === projectId ? history.url : undefined
		)
	);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.close();
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/rules/export`;
	const request = (changes = {}, token = 'secret') =>
		fetch(url, {
			method: 'POST',
			headers: { authorization: `Bearer ${token}` },
			body: JSON.stringify({ userId: 'owner', projectId, checkpointId, expectedDigest, ...changes })
		});
	assert.equal((await request({}, 'wrong')).status, 403);
	assert.equal((await request({ userId: 'editor' })).status, 403);
	assert.equal((await request({ extra: 'x' })).status, 400);
	assert.equal((await request({ userId: 'x'.repeat(5000) })).status, 413);
	const result = await request();
	assert.equal(result.status, 200);
	const archive = await result.json();
	assert.deepEqual(archive.pin, JSON.parse(JSON.stringify(pin)));
	assert.equal(archive.projectName, 'Eights');
	const snapshot = publicationSnapshot(archive.files);
	assert.equal(snapshot.rootUrl, root.url);
	assert.equal(snapshot.member('code-flow', 'game.ts')?.document.content, 'deal(5)');
	assert.equal(snapshot.members('component-data')[0].document.rows.ace.cells.c, '1');
	assert.equal(snapshot.members('component-data')[0].componentId, 'deck');
	assert.equal(snapshot.members('asset').length, 1);
	assert.equal(snapshot.members('asset')[0].document.content.length, 0);
	assert.equal(snapshot.members('feedback-markdown').length, 0);
	assert.equal(snapshot.members('asset')[0].path, 'assets/image.png');
	assert.equal(snapshot.members('table-setup')[0].document.rootId, 'root');
	await history.change((doc) => {
		doc.checkpoints[checkpointId].members.game.heads = game.heads();
	});
	assert.equal((await request()).status, 422);
	await history.change((doc) => {
		doc.checkpoints[checkpointId].members.game.heads = encodeHeads(['00'.repeat(32)]);
	});
	const missing = selectPin(projectId, history.url, history.doc()!, checkpointId);
	const pending = await request({ expectedDigest: publicationDigest(missing) });
	assert.equal(pending.status, 409);
	assert.deepEqual(await pending.json(), { code: 'sync_pending', missing: 'game.ts' });
	owner = 'revoked';
	assert.equal((await request()).status, 403);
});

test('canonical digest ignores labels and order but binds all pinned descriptors', async (t) => {
	const { history, checkpoint } = await fixture(t);
	checkpoint.rootHeads = encodeHeads(['00'.repeat(32), 'ff'.repeat(32)]);
	const digest = () => publicationDigest(publicationPin(projectId, history.url, checkpoint));
	const original = digest();
	checkpoint.rootHeads.reverse();
	checkpoint.message = 'renamed';
	checkpoint.members = Object.fromEntries(Object.entries(checkpoint.members).reverse());
	assert.equal(digest(), original);
	checkpoint.members.data.componentId = 'renamed';
	assert.notEqual(digest(), original);
	checkpoint.members.data.path = 'components/../data.csv';
	assert.throws(digest, /member/);
	checkpoint.members.data.path = 'components/Playing/data.csv';
	checkpoint.members.game.url = generateAutomergeUrl();
	assert.throws(digest, /namespace/);
});

test('rejects duplicate paths, conflicting revisions and inactive branches', async (t) => {
	const { pin, root, history, game, repo } = await fixture(t);
	const copy = structuredClone(root.doc()!);
	copy.members.unused.path = copy.members.asset.path;
	const member = pin.members.find((member) => member.id === 'unused')!;
	const original = member.path;
	member.path = copy.members.unused.path;
	assert.throws(() => verifyInventory(pin, copy), /not unique/);
	member.path = original;
	const fork = await repo.clone(game);
	await game.change((doc) => {
		doc.content = 'deal(6)';
	});
	await fork.change((doc) => {
		doc.content = 'deal(7)';
	});
	await game.merge(fork);
	pin.members.find((member) => member.id === 'game')!.heads = game.heads();
	await assert.rejects(
		resolvePublication(pin, (url) => repo.find(url)),
		/conflicting/
	);
	await history.change((doc) => {
		doc.branches.main.deletedAt = 123;
	});
	assert.throws(() => selectPin(projectId, history.url, history.doc()!, checkpointId), /branch/);
});

test('rejects mismatched inventory, missing heads and corrupted binary assets', async (t) => {
	const { pin, repo } = await fixture(t, '0'.repeat(64));
	const resolve = () => resolvePublication(pin, (url) => repo.find(url));
	await assert.rejects(resolve, /hash verification/);
	const game = pin.members.find((member) => member.id === 'game')!;
	game.path = 'wrong.ts';
	await assert.rejects(resolve, /inventory/);
	game.path = 'game.ts';
	pin.rootHeads = encodeHeads(['00'.repeat(32)]);
	await assert.rejects(resolve, SyncPending);
});
