import { expect, test, type Page, type Request } from '@playwright/test';
import { signUp } from './helpers/auth';
import { createPlaytestRoom, joinPlaytestRoom } from './helpers/playtest-room';
import { pixiState, waitForPixi } from './helpers/pixi';
import { readOpfsText, seedPixiProject, writeOpfsText } from './helpers/opfs';

const enabled = process.env.RULES_ENABLED === '1';
const project = '/app/games/crazy-eights/playtests';
const artwork = '**/api/playtests/rules/artwork';

function manifest(request: Request) {
	const wire = request.postDataBuffer()!.toString('latin1');
	const first = wire.split('\r\n', 4);
	expect(first[1]).toMatch(/^Content-Disposition: form-data; name="manifest"$/i);
	return JSON.parse(first[3]) as {
		checkpointId: string;
		entries: { side: string; part?: string; digest?: string }[];
	};
}

test('the freeform endpoint rejects legacy rules uploads even without the broker', async ({
	request
}) => {
	await signUp(request, 'Legacy publisher');
	const metadata = Buffer.from(
		JSON.stringify({ name: 'Western Cards', description: '', minPlayers: 2, maxPlayers: 2 })
	);
	const files = [
		{
			path: 'game.json',
			contentBase64: metadata.toString('base64'),
			size: metadata.length,
			contentType: 'application/json'
		}
	];
	for (const legacy of [
		{ mode: 'rules' },
		{ mode: 'freeform', rules: { gameId: 'western-draft' } }
	]) {
		const response = await request.post('/app/api/playtests', {
			data: { projectName: 'western-cards', files, ...legacy }
		});
		expect(response.status()).toBe(400);
		expect(await response.json()).toMatchObject({
			message: 'Rules playtests require a published checkpoint.'
		});
	}
});

async function openProject(page: Page) {
	await signUp(page.request, 'Rules designer');
	await seedPixiProject(page, 'crazy-eights');
	await page.goto(project);
	await expect(page.getByRole('heading', { name: 'Playtests' })).toBeVisible({ timeout: 45_000 });
}

test('playtest creation offers only enabled modes and keeps freeform available', async ({
	page
}) => {
	test.setTimeout(90_000);
	await openProject(page);
	await page.getByRole('button', { name: 'Create Playtest' }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog.getByLabel('Play mode')).toHaveCount(enabled ? 1 : 0);
	if (enabled) {
		await dialog.getByLabel('Play mode').selectOption('rules');
		await expect(dialog.getByText(/Rules ready · 2–4 players/)).toBeVisible();
		await dialog.getByLabel('Play mode').selectOption('freeform');
	}
	await dialog.getByLabel('Name').fill('Freeform session');
	await dialog.getByRole('button', { name: 'Create Playtest' }).click();
	await expect(page.getByLabel('Playtest invite link')).toHaveValue(
		/\/app\/playtests\/[\da-f-]+$/,
		{ timeout: 20_000 }
	);
});

test('rules retry pins the original checkpoint, survives reload and reuses artwork after a rules edit', async ({
	page,
	browser,
	baseURL
}) => {
	test.skip(!enabled, 'Hosted rules disabled');
	test.setTimeout(540_000);
	await openProject(page);
	await page.getByRole('button', { name: 'Share project' }).click();
	await page.getByRole('button', { name: 'Enable cloud sync' }).click();
	await expect(page.getByRole('button', { name: 'Create invitation' })).toBeVisible({
		timeout: 15_000
	});
	await page.keyboard.press('Escape');
	async function publish(name: string) {
		await page.getByRole('button', { name: 'Create Playtest' }).click();
		const dialog = page.getByRole('dialog');
		await dialog.getByLabel('Name').fill(name);
		await dialog.getByLabel('Play mode').selectOption('rules');
		await expect(dialog.getByText(/Rules ready · 2–4 players/)).toBeVisible({ timeout: 15_000 });
		const upload = page.waitForRequest(artwork, { timeout: 45_000 });
		await dialog.getByRole('button', { name: 'Create Playtest' }).click();
		return manifest(await upload);
	}
	// Chromium only includes the multipart body in intercepted requests.
	let interrupt = true;
	await page.route(artwork, (route) => {
		if (!interrupt) return route.continue();
		interrupt = false;
		return route.abort();
	});
	const original = await publish('Five-card rules');
	expect(original.entries).toHaveLength(105);
	expect(original.entries.every((entry) => entry.part && !entry.digest)).toBe(true);
	const retry = page.getByRole('button', { name: 'Retry this revision' });
	await expect(retry).toBeVisible();
	const source = await readOpfsText(page, '/crazy-eights/game.ts');
	expect(source).toContain('i < 5');
	await writeOpfsText(page, '/crazy-eights/game.ts', source.replace('i < 5', 'i < 7'));
	const repeated = page.waitForRequest(artwork);
	const accepted = page.waitForResponse(
		(response) => response.url().endsWith('/api/playtests/rules') && response.status() === 202,
		{ timeout: 60_000 }
	);
	await retry.click();
	expect(manifest(await repeated)).toEqual(original);
	const receipt = await accepted;
	const { submissionId } = await receipt.json();
	expect(receipt.request().headers()['idempotency-key']).toBeTruthy();
	const body = receipt.request().postDataJSON();
	expect(body.checkpointId).toBe(original.checkpointId);
	expect(Object.keys(body).sort()).toEqual([
		'artworkId',
		'checkpointId',
		'expectedDigest',
		'projectId'
	]);
	await expect(page.getByRole('status').filter({ hasText: /close this tab|Ready/ })).toBeVisible();
	await page.reload();
	if (process.env.RULES_TEST_BROKER_OFFLINE === '1') {
		await expect(page.getByText('Rules publishing is temporarily unavailable.')).toBeVisible({
			timeout: 60_000
		});
		await expect(page.getByLabel('Playtest invite link')).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Create Playtest' })).toBeEnabled();
		return;
	}
	await expect(page.getByLabel('Playtest invite link')).toHaveValue(
		/\/app\/playtests\/[\da-f-]+$/,
		{ timeout: 150_000 }
	);
	await expect(page.getByRole('link', { name: /View checkpoint/ })).toHaveAttribute(
		'href',
		`${project.replace('playtests', 'code-flow')}?checkpoint=${body.checkpointId}`
	);
	await expect(page.getByText(/Five-card rules/)).toBeVisible();
	const first = await page.getByLabel('Playtest invite link').inputValue();
	const host = await browser.newPage({ baseURL });
	const guest = await browser.newPage({ baseURL });
	await signUp(host.request, 'Playtest E2E');
	await signUp(guest.request, 'Guest');
	async function play(invite: string, name: string, cards: number) {
		await createPlaytestRoom(host, invite, name);
		await joinPlaytestRoom(guest, invite, name);
		for (const seat of [host, guest]) await seat.getByRole('button', { name: 'Ready' }).click();
		await Promise.all([host, guest].map(waitForPixi));
		const hands = await Promise.all(
			[host, guest].map(async (seat) => (await pixiState(seat)).handCardIds)
		);
		expect(hands[0]).toHaveLength(cards);
		expect(hands[1]).toHaveLength(cards);
		expect(new Set(hands.flat()).size).toBe(cards * 2);
	}
	await play(first, 'Original', 5);
	// Joining the invitation must not grant access to the designer's
	// publication receipt or the private raster endpoint, even with known IDs.
	const status = `/app/api/playtests/rules/${submissionId}`;
	const ready = await page.request.get(status);
	await expect(ready).toBeOK();
	expect(ready.headers()['cache-control']).toContain('no-store');
	expect((await guest.request.get(status)).status()).toBe(404);
	const next = await publish('Seven-card rules');
	expect(next.checkpointId).not.toBe(original.checkpointId);
	expect(next.entries).toHaveLength(original.entries.length);
	expect(
		next.entries.every((entry) => !entry.part && /^[a-f0-9]{64}$/.test(entry.digest ?? ''))
	).toBe(true);
	const face = next.entries.find((entry) => entry.side === 'front')!;
	const art = `/app/api/internal/rules/art/${face.digest}?publicationId=${submissionId}`;
	expect((await guest.request.get(art)).status()).toBe(404);
	const links = page.getByLabel('Playtest invite link');
	await expect(links).toHaveCount(2, { timeout: 90_000 });
	const second = await links.first().inputValue();
	expect(second).not.toBe(first);
	expect(await links.last().inputValue()).toBe(first);
	// Both the running game and fresh rooms from the old URL retain the pin.
	await host.getByRole('button', { name: 'Draw a card' }).click();
	await expect.poll(async () => (await pixiState(host)).handCardIds.length).toBe(6);
	await expect(guest.getByRole('button', { name: 'Draw a card' })).toBeEnabled();
	await play(first, 'Original after edit', 5);
	await play(second, 'New edition', 7);
	await Promise.all([host.close(), guest.close()]);
});
