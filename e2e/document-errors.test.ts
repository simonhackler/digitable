import { expect, test } from '@playwright/test';
import { readOpfsText, seedProjects, writeOpfsFiles, writeOpfsText } from './helpers/opfs';

test.beforeEach(async ({ page }) => {
	await seedProjects(page);
});

test('required SVG errors recover independently and do not block unrelated pages', async ({
	page
}) => {
	const frontPath = '/western-cards/components/western/front.svg';
	const backPath = '/western-cards/components/western/back.svg';
	await page.goto('/app/games/western-cards/decks/western/editor');
	await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible({
		timeout: 15_000
	});
	const front = await readOpfsText(page, frontPath);
	const back = await readOpfsText(page, backPath);
	await writeOpfsFiles(page, { [frontPath]: '<svg broken', [backPath]: '<svg broken' });
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	await expect(page.getByRole('alert')).toHaveCount(2);

	// Reload exercises initial dependency loading against an existing invalid file.
	await page.reload();
	await expect(page.getByRole('alert')).toHaveCount(2);
	await page.getByRole('link', { name: 'Rules', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Rules', exact: true })).toBeVisible();
	await page.goto('/app/games/western-cards/decks/western/editor');
	await expect(page.getByRole('alert')).toHaveCount(2);

	await writeOpfsText(page, frontPath, front);
	await expect(page.getByRole('alert')).toHaveCount(1);
	await expect(
		page.getByRole('heading', { name: 'components/western/back.svg', exact: true })
	).toBeVisible();
	await writeOpfsText(page, backPath, back);
	await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();

	// The recovered editor continues receiving later valid edits.
	await writeOpfsText(
		page,
		frontPath,
		'<svg xmlns="http://www.w3.org/2000/svg" width="63" height="88"><text x="5" y="20">Recovered document</text></svg>'
	);
	await expect(
		page.getByLabel('SVG canvas').getByText('Recovered document', { exact: true })
	).toBeVisible();
});

test('invalid metadata survives reload and recovers through external edits and restoration', async ({
	page
}) => {
	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
	const source = await readOpfsText(page, '/western-cards/game.json');
	await writeOpfsText(page, '/western-cards/game.json', '{ invalid json');
	await expect(page.getByRole('alert')).toContainText('game.json is not valid JSON', {
		timeout: 10_000
	});
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	await page.reload();
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	expect(await readOpfsText(page, '/western-cards/game.json')).toBe('{ invalid json');
	const recovered = {
		...JSON.parse(source),
		description: 'Metadata recovered after an invalid external edit.'
	};
	await writeOpfsText(page, '/western-cards/game.json', JSON.stringify(recovered));
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue(recovered.name);
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		recovered.description
	);
	await writeOpfsText(page, '/western-cards/game.json', '{ invalid again');
	await page.getByRole('button', { name: 'Restore game.json' }).click();
	await expect(page.getByRole('dialog')).toContainText('game.json');
	await page.getByRole('dialog').getByRole('button', { name: 'Restore file' }).click();
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		recovered.description
	);
	expect(JSON.parse(await readOpfsText(page, '/western-cards/game.json')).description).toBe(
		recovered.description
	);
});

test('an absent optional SVG becomes a live document when the file is created', async ({
	page
}) => {
	await writeOpfsText(
		page,
		'/western-cards/components/optional/data.csv',
		'id,name\n1,Optional card\n'
	);
	await page.goto('/app/games/western-cards/decks/optional/editor');
	await expect(page.getByRole('heading', { name: 'No SVG templates' })).toBeVisible();
	await writeOpfsText(
		page,
		'/western-cards/components/optional/front.svg',
		'<svg xmlns="http://www.w3.org/2000/svg" width="63" height="88"><text x="5" y="20">New optional document</text></svg>'
	);
	await expect(
		page.getByLabel('SVG canvas').getByText('New optional document', { exact: true })
	).toBeVisible();
});

test('a stale projection does not import the same playtest twice', async ({ page }) => {
	const registry = '/western-cards/feedback/playtests.json';
	const config = '/western-cards/.automerge/v3/config.json';
	const route = '/app/games/western-cards/playtests';
	const heading = page.getByRole('heading', { name: 'Playtests', exact: true });
	await writeOpfsText(page, registry, '{"version":1,"playtests":[]}');
	await page.goto(route);
	await expect(heading).toBeVisible();
	const before = await readOpfsText(page, config);
	const records = JSON.parse(await readOpfsText(page, registry));
	records.playtests.push({
		playtestId: '01234567-1234-4123-a123-123456789abc',
		name: 'One shared playtest',
		createdAt: new Date().toISOString(),
		importedFeedbackIds: []
	});
	await writeOpfsText(page, registry, JSON.stringify(records, null, 2));
	await expect(page.getByText('One shared playtest')).toBeVisible();
	await page.goto('/app/games');
	// Another client observes the saved file before receiving its updated projection.
	await writeOpfsText(page, config, before);
	await page.goto(route);
	await expect(heading).toBeVisible();
	await expect(page.getByText('One shared playtest')).toHaveCount(1);
	expect(JSON.parse(await readOpfsText(page, registry))).toEqual(records);
});

test('text-backed feedback JSON validates its schema and recovers without a storage migration', async ({
	page
}) => {
	await page.goto('/app/games/western-cards/playtests');
	await expect(page.getByRole('heading', { name: 'Playtests', exact: true })).toBeVisible();
	await writeOpfsText(
		page,
		'/western-cards/feedback/playtests.json',
		'{"version":1,"playtests":"wrong"}'
	);
	await expect(page.getByRole('alert')).toContainText('playtests');
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	await writeOpfsText(
		page,
		'/western-cards/feedback/playtests.json',
		'{"version":1,"playtests":[]}'
	);
	await expect(page.getByRole('heading', { name: 'Playtests', exact: true })).toBeVisible();
	await writeOpfsText(page, '/western-cards/feedback/playtests.json', '{broken');
	await page.getByRole('button', { name: 'Restore feedback/playtests.json' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Restore file' }).click();
	await expect(page.getByRole('heading', { name: 'Playtests', exact: true })).toBeVisible();
	expect(JSON.parse(await readOpfsText(page, '/western-cards/feedback/playtests.json'))).toEqual({
		version: 1,
		playtests: []
	});
});

test('a new invalid member of a required collection blocks the page until corrected', async ({
	page
}) => {
	await page.goto('/app/games/western-cards/setup');
	await expect(page.getByRole('heading', { name: 'Table', exact: true })).toBeVisible();
	await writeOpfsFiles(page, {
		'/western-cards/components/new/front.svg': '<svg broken',
		'/western-cards/components/new/data.csv': 'id,name\n1,New collection card\n'
	});
	await expect(
		page.getByRole('heading', { name: 'components/new/front.svg', exact: true })
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restore components/new/front.svg' })).toHaveCount(
		0
	);
	await writeOpfsText(
		page,
		'/western-cards/components/new/front.svg',
		'<svg xmlns="http://www.w3.org/2000/svg" width="63" height="88"><text id="name" x="5" y="20">New collection card</text></svg>'
	);
	await expect(page.getByRole('heading', { name: 'Table', exact: true })).toBeVisible();
	await expect(page.getByRole('status')).toContainText('Loaded');
});

test('restoration does not overwrite a file corrected while the dialog is open', async ({
	page
}) => {
	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
	const source = JSON.parse(await readOpfsText(page, '/western-cards/game.json'));
	await writeOpfsText(page, '/western-cards/game.json', '{broken');
	await page.getByRole('button', { name: 'Restore game.json' }).click();
	await writeOpfsText(
		page,
		'/western-cards/game.json',
		JSON.stringify({ ...source, description: 'A newer valid edit' })
	);
	await page.getByRole('dialog').getByRole('button', { name: 'Restore file' }).click();
	await expect(page.getByRole('dialog').getByRole('alert')).toContainText(
		'changed since the error was shown'
	);
	await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
	await expect(page.getByRole('textbox', { name: 'Game Description' })).toHaveValue(
		'A newer valid edit'
	);
	expect(JSON.parse(await readOpfsText(page, '/western-cards/game.json')).description).toBe(
		'A newer valid edit'
	);
});

test('snapshot pages require every file and recover after restoration', async ({ page }) => {
	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
	await writeOpfsText(page, '/western-cards/components/western/back.svg', '<svg broken');
	await page.getByRole('link', { name: 'Local Test', exact: true }).click();
	await page.getByRole('button', { name: 'Restore components/western/back.svg' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Restore file' }).click();
	await expect(page.getByRole('toolbar', { name: 'Play tools' })).toBeVisible({ timeout: 15_000 });
});

test('file errors do not prevent switching to another project', async ({ page }) => {
	await seedProjects(page, { projectNames: ['map'] });
	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
	await writeOpfsText(page, '/western-cards/game.json', '{broken');
	await expect(page.getByRole('heading', { name: 'Required files need attention' })).toBeVisible();
	await page.getByRole('button', { name: 'western-cards', exact: true }).click();
	await page.getByRole('menuitem', { name: /^map/ }).click();
	await expect(page).toHaveURL(/\/app\/games\/map$/);
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible({ timeout: 20_000 });
	expect(await readOpfsText(page, '/western-cards/game.json')).toBe('{broken');
});

test('initial import isolates an invalid file until a page requires it', async ({ page }) => {
	await writeOpfsText(page, '/western-cards/feedback/playtests.json', '{broken');
	await page.goto('/app/games/western-cards');
	await expect(page.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
	await page.getByRole('link', { name: 'Playtests', exact: true }).click();
	await expect(
		page.getByRole('heading', { name: 'feedback/playtests.json', exact: true })
	).toBeVisible();
	await expect(page.getByRole('button', { name: 'Restore feedback/playtests.json' })).toHaveCount(
		0
	);
	await writeOpfsText(
		page,
		'/western-cards/feedback/playtests.json',
		'{"version":1,"playtests":[]}'
	);
	await expect(page.getByRole('heading', { name: 'Playtests', exact: true })).toBeVisible();
});
