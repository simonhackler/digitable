import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { opfsEntryExists, readOpfsText, seedProjects, writeOpfsText } from './helpers/opfs';

test.describe.configure({ mode: 'serial' });

let gamesContext: BrowserContext | null = null;

async function withGamesPage(run: (page: Page) => Promise<void>) {
	if (!gamesContext) throw new Error('Games context was not initialized');
	const page = await gamesContext.newPage();
	try {
		await page.goto('/app/games');
		await run(page);
	} finally {
		await page.close();
	}
}

function gamesTest(name: string, run: (page: Page) => Promise<void>) {
	test(name, async () => {
		await withGamesPage(run);
	});
}

async function showDeckInSidebar(page: Page, deckName: string) {
	const deckLink = page.getByRole('link', { name: deckName, exact: true });
	const decksButton = page.getByRole('button', { name: 'Decks' });
	if ((await decksButton.getAttribute('aria-expanded')) !== 'true') {
		await decksButton.click();
	}
	await expect(deckLink).toBeVisible();
}

test.beforeAll(async ({ browser }, testInfo) => {
	gamesContext = await browser.newContext({
		baseURL: testInfo.project.use.baseURL as string | undefined
	});
	const page = await gamesContext.newPage();
	try {
		await seedProjects(page);
	} finally {
		await page.close();
	}
});

test.afterAll(async () => {
	await gamesContext?.close();
	gamesContext = null;
});

gamesTest('create new game and delete it', async (page) => {
	const gameName = 'Create Game Test';
	const gameDescription = 'A quick test game description that is long enough for validation.';

	await page.getByRole('button', { name: 'Create Game' }).first().click();
	await page.getByRole('textbox', { name: 'Gamename' }).fill(gameName);
	await page.getByRole('button', { name: 'Create', exact: true }).click();

	await expect(page).toHaveURL(/\/app\/games\/Create_Game_Test/);
	await expect(page.getByText('Create New Board Game')).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue(gameName);

	await page.getByRole('textbox', { name: 'Game Description' }).fill(gameDescription);
	await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).click();

	await expect(page.getByText('Game created successfully!')).toBeVisible();
	await page.reload();
	await expect(page).toHaveURL(/\/app\/games\/Create_Game_Test/);
	await expect(page.getByText('Edit Board Game')).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue(gameName);
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		gameDescription
	);
	await page.getByRole('button', { name: 'Delete' }).click();
	await page.getByRole('textbox', { name: 'Enter "Create Game Test" to' }).fill(gameName);
	await page.getByRole('button', { name: 'Delete' }).nth(1).click();
	await expect(page).toHaveURL(/\/app\/games$/);
	await expect(page.getByRole('main').getByText('Create_Game_Test', { exact: true })).toHaveCount(
		0
	);
});

gamesTest('created game appears in the games overview and can create a deck', async (page) => {
	const gameName = 'Overview Create Test';
	const folderName = 'Overview_Create_Test';
	const deckName = 'new_game_deck';
	const gameDescription = 'A created game should appear on the overview immediately after saving.';
	const secondGameName = 'Second Overview Test';
	const secondFolderName = 'Second_Overview_Test';
	const secondGameDescription =
		'A second created game should also appear on the overview after saving.';

	await page.getByRole('button', { name: 'Create Game' }).first().click();
	await page.getByRole('textbox', { name: 'Gamename' }).fill(gameName);
	await page.getByRole('button', { name: 'Create', exact: true }).click();

	await expect(page).toHaveURL(new RegExp(`/app/games/${folderName}`));
	await page.getByRole('textbox', { name: 'Game Description' }).fill(gameDescription);
	await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).click();
	await expect(page.getByText('Game created successfully!')).toBeVisible();

	await page.goto('/app/games');
	await expect(page.getByRole('main').getByText(folderName)).toBeVisible();

	await page.getByRole('main').getByText(folderName).click();
	await expect(page).toHaveURL(new RegExp(`/app/games/${folderName}`));
	await page.getByRole('button', { name: 'Decks' }).click();
	await page.getByRole('button', { name: 'New' }).click();
	await page.getByPlaceholder('deck name').fill(deckName);
	await expect(page.getByRole('button', { name: 'Create new deck' })).toBeEnabled();
	await page.getByRole('button', { name: 'Create new deck' }).click();

	await expect(page).toHaveURL(new RegExp(`/app/games/${folderName}/decks/${deckName}/editor`));
	await expect(page.getByRole('link', { name: deckName, exact: true })).toBeVisible();

	await page.goto('/app/games');
	await page.getByRole('button', { name: 'Create Game' }).first().click();
	await page.getByRole('textbox', { name: 'Gamename' }).fill(secondGameName);
	await page.getByRole('button', { name: 'Create', exact: true }).click();

	await expect(page).toHaveURL(new RegExp(`/app/games/${secondFolderName}`));
	await page.getByRole('textbox', { name: 'Game Description' }).fill(secondGameDescription);
	await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).click();
	await expect(page.getByText('Game created successfully!')).toBeVisible();

	await page.goto('/app/games');
	await expect(page.getByRole('main').getByText(secondFolderName)).toBeVisible();
});

gamesTest('game metadata reconciles through Automerge', async (page) => {
	await page.goto('/app/games/western-cards');
	await expect(page.getByText('Edit Board Game')).toBeVisible();
	await expect
		.poll(() => opfsEntryExists(page, '/western-cards/.automerge/config.json'))
		.toBe(true);

	const description = 'Metadata saved through the Automerge project session.';
	await page.getByRole('textbox', { name: 'Game Description' }).fill(description);
	await page.getByRole('button', { name: 'Update' }).click();
	await expect(page.getByText('Game updated successfully!')).toBeVisible();

	const saved = JSON.parse(await readOpfsText(page, '/western-cards/game.json'));
	expect(saved.description).toBe(description);
	expect(saved.tags).toEqual(['Wild West', 'Dinosaurs']);
	expect(saved.digitableVersion).toBe('0.0.1');

	const externalDescription = 'Metadata changed outside Digitable.';
	await writeOpfsText(
		page,
		'/western-cards/game.json',
		`${JSON.stringify({ ...saved, description: externalDescription }, null, 2)}\n`
	);
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		externalDescription,
		{ timeout: 10_000 }
	);

	await writeOpfsText(page, '/western-cards/game.json', '{ invalid json');
	await expect(page.getByRole('alert')).toContainText('game.json is not valid JSON', {
		timeout: 10_000
	});
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	expect(await readOpfsText(page, '/western-cards/game.json')).toBe('{ invalid json');

	const recoveredDescription = 'Metadata recovered after an invalid external edit.';
	await writeOpfsText(
		page,
		'/western-cards/game.json',
		`${JSON.stringify({ ...saved, description: recoveredDescription }, null, 2)}\n`
	);
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		recoveredDescription,
		{ timeout: 10_000 }
	);

	await writeOpfsText(page, '/western-cards/game.json', '{ invalid again');
	await page.getByRole('button', { name: 'Restore game.json' }).click();
	await expect(page.getByRole('dialog')).toContainText('game.json');
	await page.getByRole('dialog').getByRole('button', { name: 'Restore file' }).click();
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		recoveredDescription
	);
	expect(JSON.parse(await readOpfsText(page, '/western-cards/game.json')).description).toBe(
		recoveredDescription
	);
});

gamesTest('game metadata synchronizes between tabs', async (page) => {
	if (!gamesContext) throw new Error('Games context was not initialized');
	const peer = await gamesContext.newPage();
	try {
		await Promise.all([
			page.goto('/app/games/western-cards'),
			peer.goto('/app/games/western-cards')
		]);
		await Promise.all([
			expect(page.getByText('Edit Board Game')).toBeVisible(),
			expect(peer.getByText('Edit Board Game')).toBeVisible()
		]);

		const description = 'Description merged from the first tab.';
		await page.getByRole('textbox', { name: 'Game Description' }).fill(description);
		await expect(peer.getByRole('textbox', { name: 'Game Description' })).toHaveValue(description);

		const name = 'Collaborative Western Cards';
		await peer.getByRole('textbox', { name: 'Game Name' }).fill(name);
		await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue(name);
		await page.getByRole('button', { name: 'Update' }).click();
		await expect
			.poll(async () => JSON.parse(await readOpfsText(page, '/western-cards/game.json')))
			.toMatchObject({ name, description });
	} finally {
		await peer.close();
	}
});

gamesTest('create new deck and delete it', async (page) => {
	const deckName = 'e2e_deck';

	await page.getByRole('main').getByText('western-cards').click();
	await page.getByRole('button', { name: 'Decks' }).click();
	await page.getByRole('button', { name: 'New' }).click();

	await page.getByPlaceholder('deck name').fill(deckName);
	await page.getByRole('button', { name: 'Create new deck' }).click();

	await expect(page).toHaveURL(new RegExp(`/app/games/western-cards/decks/${deckName}/editor`));
	await expect(page.getByRole('link', { name: deckName, exact: true })).toBeVisible();
	for (let attempt = 0; attempt < 3; attempt++) {
		await page.reload();
		await showDeckInSidebar(page, deckName);
		await page.getByRole('button', { name: `More for ${deckName}` }).click();
		await page.getByRole('menuitem', { name: 'Spreadsheet', exact: true }).click();
		await expect(page).toHaveURL(new RegExp(`/app/games/western-cards/decks/${deckName}/data`));
		await page.getByRole('link', { name: deckName, exact: true }).click();
		await expect(page).toHaveURL(new RegExp(`/app/games/western-cards/decks/${deckName}/editor`));
	}
	await page.reload();
	await expect(page).toHaveURL(new RegExp(`/app/games/western-cards/decks/${deckName}/editor`));
	await showDeckInSidebar(page, deckName);
	await page.getByRole('button', { name: `More for ${deckName}` }).click();
	await page.getByRole('menuitem', { name: 'Delete' }).click();
	await expect(page.getByRole('link', { name: deckName, exact: true })).not.toBeVisible();
	await expect(page).toHaveURL(new RegExp(`/app/games/western-cards$`));
});

gamesTest(
	'rename deck preserves files, validates names, and persists after reload',
	async (page) => {
		const originalDeckName = 'rename_source_deck';
		const renamedDeckName = 'rename_target_deck';
		const dataCsv = 'id,name,count\nscout,Scout,3\n';

		await page.getByRole('main').getByText('western-cards').click();
		await page.getByRole('button', { name: 'Decks' }).click();
		await page.getByRole('button', { name: 'New' }).click();
		await page.getByPlaceholder('deck name').fill(originalDeckName);
		await page.getByRole('button', { name: 'Create new deck' }).click();

		await expect(page).toHaveURL(
			new RegExp(`/app/games/western-cards/decks/${originalDeckName}/editor`)
		);
		await writeOpfsText(page, `/western-cards/components/${originalDeckName}/data.csv`, dataCsv);

		await page.goto('/app/games/western-cards');
		await showDeckInSidebar(page, originalDeckName);
		await page.getByRole('link', { name: originalDeckName, exact: true }).click();
		await expect(page).toHaveURL(
			new RegExp(`/app/games/western-cards/decks/${originalDeckName}/editor`)
		);
		await showDeckInSidebar(page, originalDeckName);
		await page.getByRole('button', { name: `More for ${originalDeckName}` }).click();
		await page.getByRole('menuitem', { name: 'Rename' }).click();
		await page.getByRole('textbox', { name: 'Deck name' }).fill('bad deck');
		await page.getByRole('button', { name: 'Rename deck' }).click();
		await expect(page.getByRole('alert')).toContainText(
			'letters, numbers, underscores, and hyphens'
		);
		await expect(page.getByRole('link', { name: originalDeckName, exact: true })).toBeVisible();

		await page.getByRole('textbox', { name: 'Deck name' }).fill('western');
		await page.getByRole('button', { name: 'Rename deck' }).click();
		await expect(page.getByRole('alert')).toContainText('already exists');
		await expect(page.getByRole('link', { name: originalDeckName, exact: true })).toBeVisible();

		await page.getByRole('textbox', { name: 'Deck name' }).fill(renamedDeckName);
		await page.getByRole('button', { name: 'Rename deck' }).click();

		await expect(page).toHaveURL(
			new RegExp(`/app/games/western-cards/decks/${renamedDeckName}/editor`)
		);
		await showDeckInSidebar(page, renamedDeckName);
		await expect(page.getByRole('link', { name: originalDeckName, exact: true })).not.toBeVisible();
		await expect(await opfsEntryExists(page, `/western-cards/components/${originalDeckName}`)).toBe(
			false
		);
		await expect(
			await readOpfsText(page, `/western-cards/components/${renamedDeckName}/data.csv`)
		).toBe(dataCsv);
		await expect(
			await opfsEntryExists(page, `/western-cards/components/${renamedDeckName}/front.svg`)
		).toBe(true);
		await expect(
			await opfsEntryExists(page, `/western-cards/components/${renamedDeckName}/back.svg`)
		).toBe(true);

		await page.reload();
		await expect(page).toHaveURL(
			new RegExp(`/app/games/western-cards/decks/${renamedDeckName}/editor`)
		);
		await showDeckInSidebar(page, renamedDeckName);
		await expect(page.getByRole('link', { name: originalDeckName, exact: true })).not.toBeVisible();
	}
);

gamesTest('create new game from project switcher', async (page) => {
	const gameName = 'Switcher Create Test';
	const folderName = 'Switcher_Create_Test';
	const gameDescription = 'A game created from the project switcher keeps the creator on metadata.';

	await page.getByRole('main').getByText('western-cards').click();

	await page.getByRole('button', { name: /western-cards/ }).click();
	await page.getByRole('menuitem', { name: 'New Game' }).click();
	await page.getByRole('textbox', { name: 'Gamename' }).fill(gameName);
	await page.getByRole('button', { name: 'Create', exact: true }).click();

	await expect(page).toHaveURL(new RegExp(`/app/games/${folderName}`));
	await expect(page.getByText('Create New Board Game')).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue(gameName);

	await page.getByRole('textbox', { name: 'Game Description' }).fill(gameDescription);
	await page.getByRole('main').getByRole('button', { name: 'Create', exact: true }).click();
	await expect(page.getByText('Game created successfully!')).toBeVisible();

	await page.goto('/app/games');
	await expect(page.getByRole('main').getByText(folderName)).toBeVisible();
});

gamesTest('layout route no longer renders the layout editor', async (page) => {
	const response = await page.goto('/app/games/western-cards/decks/western/layout');
	expect(response?.status()).toBe(404);
	await expect(page.getByRole('button', { name: 'Upload' })).not.toBeVisible();
});
