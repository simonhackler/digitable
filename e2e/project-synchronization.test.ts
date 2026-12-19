import { expect, test, type BrowserContext } from '@playwright/test';
import { signUp } from './helpers/auth';
import { joinProject, readDeckMembers } from './helpers/collaboration';
import {
	openOpfsSeedPage,
	readOpfsBytes,
	readOpfsText,
	opfsEntryExists,
	saveOpfsStoragePreference,
	seedProjects,
	migrateProjectsIfPrompted,
	useBrowserStorage,
	writeBufferToOPFS,
	writeOpfsText
} from './helpers/opfs';

test.setTimeout(60_000);

async function createAuthenticatedContext(
	browser: import('@playwright/test').Browser,
	baseURL: string
) {
	const context = await browser.newContext({ baseURL });
	await signUp(context.request, 'Automerge Sync E2E');
	return context;
}

async function closeContexts(contexts: BrowserContext[]) {
	await Promise.all(contexts.map((context) => context.close()));
}

async function expectSyncSocket(page: import('@playwright/test').Page) {
	const connected = await page.evaluate(
		() =>
			new Promise<boolean>((resolve) => {
				const url = new URL('/app/sync', window.location.href);
				url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
				const socket = new WebSocket(url);
				socket.addEventListener(
					'open',
					() => {
						socket.close();
						resolve(true);
					},
					{ once: true }
				);
				socket.addEventListener('error', () => resolve(false), { once: true });
			})
	);
	expect(connected).toBe(true);
}

test('syncs an authenticated project between isolated browser contexts', async ({
	browser
}, testInfo) => {
	const baseURL = testInfo.project.use.baseURL as string;
	const first = await createAuthenticatedContext(browser, baseURL);
	const contexts = [first];
	try {
		const firstPage = await first.newPage();
		const project = `automerge-websocket-${Date.now()}`;
		await openOpfsSeedPage(firstPage);
		await writeOpfsText(
			firstPage,
			`/${project}/game.json`,
			`${JSON.stringify({
				name: 'Automerge WebSocket',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Initial description',
				tags: []
			})}\n`
		);
		await useBrowserStorage(firstPage);
		await expectSyncSocket(firstPage);
		await firstPage.goto(`/app/games/${project}`);
		await expect(firstPage.getByText('Edit Board Game')).toBeVisible();
		const config = await readOpfsText(firstPage, `/${project}/.automerge/config.json`);

		const second = await browser.newContext({
			baseURL,
			storageState: await first.storageState()
		});
		contexts.push(second);
		const secondPage = await second.newPage();
		await openOpfsSeedPage(secondPage);
		await writeOpfsText(
			secondPage,
			`/${project}/game.json`,
			`${JSON.stringify({
				name: 'Automerge WebSocket',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Initial description',
				tags: []
			})}\n`
		);
		await writeOpfsText(secondPage, `/${project}/.automerge/config.json`, config);
		await useBrowserStorage(secondPage);
		await expectSyncSocket(secondPage);
		await secondPage.goto(`/app/games/${project}`);
		await expect(secondPage.getByText('Edit Board Game')).toBeVisible();

		const description = 'Synchronized through the authenticated WebSocket server.';
		await firstPage.getByLabel('Game Description').fill(description);
		await firstPage.getByRole('main').getByRole('button', { name: 'Update', exact: true }).click();
		await expect(async () => {
			expect(await readOpfsText(secondPage, `/${project}/game.json`)).toContain(description);
		}).toPass({ timeout: 5000 });
	} finally {
		await closeContexts(contexts);
	}
});

test('shares a project and syncs deck rename, deletion, and recreation between users', async ({
	browser
}, testInfo) => {
	const baseURL = testInfo.project.use.baseURL as string;
	const owner = await createAuthenticatedContext(browser, baseURL);
	const collaborator = await createAuthenticatedContext(browser, baseURL);
	const contexts = [owner, collaborator];
	try {
		const ownerPage = await owner.newPage();
		const project = `shared-project-${Date.now()}`;
		await openOpfsSeedPage(ownerPage);
		await writeOpfsText(
			ownerPage,
			`/${project}/game.json`,
			`${JSON.stringify({
				name: 'Shared Automerge Project',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Created by the owner',
				tags: ['shared']
			})}\n`
		);
		for (const side of ['front', 'back']) {
			await writeOpfsText(
				ownerPage,
				`/${project}/components/cards/${side}.svg`,
				'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>'
			);
		}
		await useBrowserStorage(ownerPage);
		await ownerPage.goto(`/app/games/${project}`);
		await expect(ownerPage.getByText('Edit Board Game')).toBeVisible();

		const collaboratorPage = await collaborator.newPage();
		await joinProject(ownerPage, collaboratorPage, 'joined-shared-project');
		await expect(collaboratorPage.getByLabel('Game Description')).toHaveValue(
			'Created by the owner'
		);

		const description = 'Edited by the collaborator through the shared project.';
		await collaboratorPage.getByLabel('Game Description').fill(description);
		await collaboratorPage
			.getByRole('main')
			.getByRole('button', { name: 'Update', exact: true })
			.click();
		await expect(ownerPage.getByLabel('Game Description')).toHaveValue(description);
		await expect
			.poll(() => readOpfsText(ownerPage, `/${project}/game.json`))
			.toContain(description);

		// Load the component, then return to details without discarding its session handles.
		await collaboratorPage.goto('/app/games/joined-shared-project/decks/cards/editor');
		await expect(
			collaboratorPage.getByRole('toolbar', { name: 'Layout editor toolbar' })
		).toBeVisible();
		await collaboratorPage.getByRole('button', { name: /^joined-shared-project/ }).click();
		await collaboratorPage.getByRole('menuitem', { name: /joined-shared-project/ }).click();
		await expect(collaboratorPage.getByLabel('Game Description')).toHaveValue(description);
		await ownerPage.getByRole('button', { name: 'Decks', exact: true }).click();
		await ownerPage.getByRole('button', { name: 'More for cards' }).click();
		await ownerPage.getByRole('menuitem', { name: 'Rename' }).click();
		await ownerPage.getByRole('textbox', { name: 'Deck name' }).fill('renamed');
		await ownerPage.getByRole('button', { name: 'Rename deck' }).click();
		await expect
			.poll(() =>
				opfsEntryExists(collaboratorPage, '/joined-shared-project/components/renamed/front.svg')
			)
			.toBe(true);

		const original = await readDeckMembers(ownerPage, project, 'renamed');
		expect(original).toHaveLength(2);
		await ownerPage.getByRole('button', { name: 'More for renamed' }).click();
		await ownerPage.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		await expect(collaboratorPage.locator('a[href$="/decks/renamed/editor"]')).toHaveCount(0);
		// A separate synced edit is a round-trip barrier after deletion.
		await ownerPage.getByLabel('Game Description').fill('After deck deletion');
		await ownerPage.getByRole('main').getByRole('button', { name: 'Update', exact: true }).click();
		await expect(collaboratorPage.getByLabel('Game Description')).toHaveValue(
			'After deck deletion'
		);
		await collaboratorPage.reload();
		await collaboratorPage.getByRole('button', { name: 'Decks', exact: true }).click();
		await collaboratorPage.getByRole('button', { name: 'New', exact: true }).click();
		await collaboratorPage.getByPlaceholder('deck name').fill('renamed');
		await collaboratorPage.getByRole('button', { name: 'Create new deck' }).click();
		await expect(
			collaboratorPage.getByRole('toolbar', { name: 'Layout editor toolbar' })
		).toBeVisible();
		await expect
			.poll(
				async () =>
					(await readDeckMembers(collaboratorPage, 'joined-shared-project', 'renamed')).length
			)
			.toBe(2);
		const replacement = await readDeckMembers(collaboratorPage, 'joined-shared-project', 'renamed');
		expect(replacement.every(([id]) => !original.some(([previous]) => previous === id))).toBe(true);
		await expect
			.poll(async () =>
				(await readDeckMembers(ownerPage, project, 'renamed')).map(([id]) => id).sort()
			)
			.toEqual(replacement.map(([id]) => id).sort());
		const front = await readOpfsText(
			collaboratorPage,
			'/joined-shared-project/components/renamed/front.svg'
		);
		await expect(async () => {
			expect(await readOpfsText(ownerPage, `/${project}/components/renamed/front.svg`)).toBe(front);
		}).toPass({ timeout: 10_000 });
		await ownerPage.reload();
		await ownerPage.getByRole('button', { name: 'Decks', exact: true }).click();
		await expect(ownerPage.locator('a[href$="/decks/renamed/editor"]')).toHaveCount(1);
	} finally {
		await closeContexts(contexts);
	}
});

test('rejects an unauthenticated sync WebSocket upgrade', async ({ browser }, testInfo) => {
	const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL as string });
	try {
		const page = await context.newPage();
		await page.goto('/app/sign-in');
		const rejected = await page.evaluate(
			() =>
				new Promise<boolean>((resolve) => {
					const url = new URL('/app/sync', window.location.href);
					url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
					const socket = new WebSocket(url);
					socket.addEventListener('open', () => resolve(false), { once: true });
					socket.addEventListener('error', () => resolve(true), { once: true });
				})
		);
		expect(rejected).toBe(true);
	} finally {
		await context.close();
	}
});

test('resumes an interrupted first open with only the storage adapter ID', async ({ page }) => {
	await seedProjects(page);
	const key = Buffer.from('storage-adapter-id').toString('hex');
	await writeOpfsText(
		page,
		`/western-cards/.automerge/storage/73/${key}/value`,
		crypto.randomUUID()
	);

	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue('Western Cards');
	expect(await opfsEntryExists(page, '/western-cards/.automerge/config.json')).toBe(true);
});

test('protects other Automerge data in the adapter ID shard when config is missing', async ({
	page
}) => {
	await seedProjects(page);
	const key = Buffer.from('saved-document').toString('hex');
	await writeOpfsText(page, `/western-cards/.automerge/storage/73/${key}/value`, 'existing data');

	await page.goto('/app/games/western-cards');
	await expect(page.getByText(/refusing to create a new project identity/)).toBeVisible();
});

test('bootstraps every recognized project file into Automerge', async ({ page }) => {
	const project = 'automerge-all-files';
	await openOpfsSeedPage(page);
	await writeOpfsText(
		page,
		`/${project}/game.json`,
		`${JSON.stringify({
			name: 'Automerge all files',
			minPlayers: 1,
			maxPlayers: 4,
			description: 'A complete synchronization fixture.',
			tags: []
		})}\n`
	);
	await writeOpfsText(page, `/${project}/rules.md`, '# Rules\n');
	await writeOpfsText(page, `/${project}/components/cards/front.svg`, '<svg></svg>\n');
	await writeOpfsText(page, `/${project}/components/cards/back.svg`, '<svg></svg>\n');
	await writeOpfsText(page, `/${project}/components/cards/data.csv`, 'id,name\ncard-1,Ace\n');
	await writeOpfsText(page, `/${project}/setup/table.svg`, '<svg></svg>\n');
	await writeOpfsText(
		page,
		`/${project}/feedback/playtests.json`,
		'{"version":1,"playtests":[]}\n'
	);
	await writeOpfsText(page, `/${project}/feedback/session/note.md`, '# Useful feedback\n');
	await writeBufferToOPFS(page, `/${project}/assets/token.png`, Buffer.from([0, 1, 2, 255]));
	await writeOpfsText(page, `/${project}/tts-export/run/result.json`, '{}\n');
	await writeOpfsText(page, `/${project}/components/cards/source.ods`, 'not a project file\n');
	await saveOpfsStoragePreference(page);
	await page.goto('/app/games');
	await migrateProjectsIfPrompted(page);

	await page.goto(`/app/games/${project}`);
	await expect(page.getByText('Edit Board Game')).toBeVisible();

	await expect
		.poll(async () => JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`)))
		.toMatchObject({ version: 3 });
	const expectedPaths = [
		'assets/token.png',
		'components/cards/back.svg',
		'components/cards/data.csv',
		'components/cards/front.svg',
		'feedback/playtests.json',
		'feedback/session/note.md',
		'game.json',
		'rules.md',
		'setup/table.svg'
	];
	await expect
		.poll(
			async () => {
				const config = JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`));
				return Object.values(config.projections)
					.map((projection) => (projection as { path: string }).path)
					.sort();
			},
			{ timeout: 15_000 }
		)
		.toEqual(expectedPaths);
	const saved = JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`));
	const rules = Object.entries(saved.projections).find(
		([, projection]) => (projection as { path: string }).path === 'rules.md'
	);
	expect(rules).toBeDefined();
	const [rulesId, originalRules] = rules!;
	await writeOpfsText(page, `/${project}/rules.md`, '# Externally updated rules\n');
	await expect
		.poll(async () => {
			const updated = JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`))
				.projections[rulesId];
			return (
				updated.hash !== (originalRules as { hash: string }).hash &&
				updated.url === (originalRules as { url: string }).url
			);
		})
		.toBe(true);
	expect(await readOpfsText(page, `/${project}/rules.md`)).toBe('# Externally updated rules\n');

	const asset = Object.entries(saved.projections).find(
		([, projection]) => (projection as { path: string }).path === 'assets/token.png'
	);
	expect(asset).toBeDefined();
	const [assetId, originalAsset] = asset!;
	await writeBufferToOPFS(page, `/${project}/assets/token.png`, Buffer.from([9, 8, 7, 6, 5]));
	await expect
		.poll(async () => {
			const updated = JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`))
				.projections[assetId];
			return updated.url;
		})
		.not.toBe((originalAsset as { url: string }).url);
	expect(await readOpfsBytes(page, `/${project}/assets/token.png`)).toEqual([9, 8, 7, 6, 5]);

	await writeOpfsText(page, `/${project}/components/tokens/front.svg`, '<svg id="tokens"></svg>\n');
	await expect
		.poll(async () => {
			const updated = JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`));
			return Object.values(updated.projections).map(
				(projection) => (projection as { path: string }).path
			);
		})
		.toContain('components/tokens/front.svg');
	const rootUrl = JSON.parse(
		await readOpfsText(page, `/${project}/.automerge/config.json`)
	).rootUrl;
	await page.reload();
	await expect(page.getByText('Edit Board Game')).toBeVisible();
	expect(JSON.parse(await readOpfsText(page, `/${project}/.automerge/config.json`)).rootUrl).toBe(
		rootUrl
	);
});
