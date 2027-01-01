import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
	stringifyAutomergeUrl,
	type BinaryDocumentId
} from '../packages/app/node_modules/@automerge/automerge-repo/dist/entrypoints/fullfat.js';
import { signUp } from './helpers/auth';

const route = '/app/api/playtests/rules';
const enabled = process.env.RULES_ENABLED === '1';

test('rules submissions require authentication when enabled and are otherwise unavailable', async ({
	request
}) => {
	for (const response of [
		await request.post(route),
		await request.post(`${route}/artwork`),
		await request.get(`${route}/${randomUUID()}`)
	]) {
		expect(response.status()).toBe(enabled ? 401 : 404);
	}
});

test('publication validates the wire request before looking up a project', async ({
	request,
	baseURL
}) => {
	test.skip(!enabled, 'Hosted rules disabled');
	await signUp(request, 'Rules publisher');
	const headers = {
		origin: new URL(baseURL!).origin,
		'content-type': 'application/json',
		'idempotency-key': randomUUID()
	};
	const body = JSON.stringify({
		projectId: randomBytes(16).toString('hex'),
		checkpointId: `checkpoint-${randomBytes(32).toString('hex')}`,
		expectedDigest: randomBytes(32).toString('hex'),
		artworkId: randomUUID()
	});
	const send = async (data: string, extra = {}) =>
		(await request.post(route, { headers: { ...headers, ...extra }, data })).status();
	expect(await send(body, { origin: 'https://example.com' })).toBe(403);
	expect(await send(body, { 'content-encoding': 'gzip' })).toBe(415);
	expect(await send(body, { 'idempotency-key': 'invalid key' })).toBe(400);
	expect(await send(body.padEnd(4097))).toBe(413);
	expect(await send(body.replace('{', '{"project\\u0049d":"other",'))).toBe(400);
	expect(await send(body.replace('{', '{"projectName":"other",'))).toBe(400);
	expect(await send(body.padEnd(4096))).toBe(403);
	expect((await request.get(`${route}/${randomUUID()}`)).status()).toBe(404);
});

test('only the owner can stage artwork and retry publication while the checkpoint is syncing', async ({
	request,
	page,
	baseURL
}) => {
	test.skip(!enabled, 'Hosted rules disabled');
	test.setTimeout(75_000);
	await signUp(request, 'Artwork publisher');
	const claim = randomBytes(32);
	const id = createHash('sha256').update(claim).digest().subarray(0, 16);
	const headers = { origin: new URL(baseURL!).origin };
	const image = {
		name: 'image.webp',
		mimeType: 'image/webp',
		buffer: Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
	};
	const slot = { cardId: 'card', side: 'front', part: 'image0' };
	const pin = {
		projectId: id.toString('hex'),
		checkpointId: `checkpoint-${randomBytes(32).toString('hex')}`,
		expectedDigest: randomBytes(32).toString('hex')
	};
	const manifest = JSON.stringify({ ...pin, entries: [slot, { ...slot, side: 'back' }] });
	const historyUrl = stringifyAutomergeUrl(new Uint8Array(id) as BinaryDocumentId);
	const upload = (multipart: Record<string, string | typeof image>) =>
		request.post(`${route}/artwork`, { headers, multipart });
	expect((await upload({ manifest, image0: image })).status()).toBe(403);
	const registered = await request.post('/app/api/project-access', {
		headers,
		data: { action: 'enable', historyUrl, claim: claim.toString('hex') }
	});
	await expect(registered).toBeOK();
	expect((await upload({ image0: image, manifest })).status()).toBe(400);
	const oversized = await upload({ manifest: manifest.padEnd(256 * 1024 + 1) });
	expect(oversized.status()).toBe(413);
	expect(await oversized.json()).toMatchObject({ code: 'limit' });
	expect(
		(await upload({ manifest: manifest.replace('"back"', '"front"'), image0: image })).status()
	).toBe(400);
	expect((await upload({ manifest })).status()).toBe(400);
	expect((await upload({ manifest, image0: image, extra: image })).status()).toBe(400);
	expect(
		(
			await upload({ manifest, image0: { ...image, buffer: Buffer.alloc(4 * 1024 ** 2 + 1) } })
		).status()
	).toBe(413);
	const staged = await upload({ manifest, image0: image });
	await expect(staged).toBeOK();
	const unavailable = await upload({
		manifest: JSON.stringify({
			...pin,
			entries: [{ side: 'background', digest: pin.expectedDigest }]
		})
	});
	expect(unavailable.status()).toBe(403);
	expect(await unavailable.json()).toMatchObject({ code: 'reuse_expired' });
	const receipt = await staged.json();
	expect(receipt).toEqual({ artworkId: expect.any(String) });
	const submission = {
		headers: { ...headers, 'idempotency-key': randomUUID() },
		data: { ...pin, artworkId: receipt.artworkId }
	};
	const pending = await request.post(route, submission);
	expect(pending.status()).toBe(409);
	expect(await pending.json()).toEqual({ code: 'sync_pending' });
	expect((await request.post(route, submission)).status()).toBe(409);
	const expired = await request.post(route, {
		...submission,
		data: { ...pin, artworkId: randomUUID() }
	});
	expect(expired.status()).toBe(400);
	expect(await expired.json()).toMatchObject({ code: 'artwork_expired' });

	await signUp(page.request, 'Project editor');
	const invitation = await request.post('/app/api/project-access', {
		headers,
		data: { action: 'invite', historyUrl }
	});
	const editor = await page.request.post('/app/api/project-access', {
		headers,
		data: { action: 'accept', token: (await invitation.json()).invitation }
	});
	await expect(editor).toBeOK();
	const denied = await page.request.post(`${route}/artwork`, {
		headers,
		multipart: { manifest, image0: image }
	});
	expect(denied.status()).toBe(403);
	expect((await page.request.post(route, submission)).status()).toBe(403);
});
