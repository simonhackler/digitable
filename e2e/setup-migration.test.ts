import { expect, test } from '@playwright/test';
import legacy from './fixtures/legacy-table.json' with { type: 'json' };
import { openOpfsSeedPage, readOpfsText, useBrowserStorage, writeOpfsFiles } from './helpers/opfs';
import { pixiSlotPoint, waitForPixi } from './helpers/pixi';

test('legacy Automerge tables upgrade in place and historical tables remain playable', async ({
	page
}) => {
	test.setTimeout(90_000);
	await openOpfsSeedPage(page);
	// Real persisted Automerge snapshots from the text-backed table schema.
	await writeOpfsFiles(
		page,
		Object.fromEntries([
			...Object.entries(legacy.files).map(([path, value]) => [`/legacy-table/${path}`, value]),
			...Object.entries(legacy.storage).map(([path, value]) => [
				`/legacy-table/${path}`,
				Buffer.from(value, 'base64')
			])
		])
	);
	await useBrowserStorage(page);
	const historical = '/app/games/legacy-table/setup?checkpoint=checkpoint-legacy&e2e';
	await page.goto(historical);
	await expect(page.getByText('Viewing historical checkpoint · Read only')).toBeVisible();
	await expect(page.locator('[id="legacy-slot"]')).toHaveAttribute('data-slot-rows', '4');
	await page.goto('/app/games/legacy-table/play?checkpoint=checkpoint-legacy&e2e');
	await waitForPixi(page);
	await pixiSlotPoint(page, 'legacy-slot');

	await page.goto('/app/games/legacy-table/setup?e2e');
	await expect(page.getByRole('status')).toContainText('Loaded');
	await expect(page.locator('[id="legacy-slot"]')).toBeVisible();
	await page.evaluate(() => {
		(
			window as Window & { __svgEditorController: { selectTreeElement: (id: string) => void } }
		).__svgEditorController.selectTreeElement('legacy-slot');
	});
	await page.getByLabel('Slot grid rows').fill('2');
	await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect(page.getByRole('status')).toContainText('Autosaved');
	await expect(page.locator('[data-digitable-kind="slot"]')).toHaveCount(2);
	const saved = await readOpfsText(page, '/legacy-table/setup/table.svg');
	expect(saved).toContain('data-svg-table-node-id');
	const config = JSON.parse(await readOpfsText(page, '/legacy-table/.automerge/config.json'));
	expect(config.projections.table.url).toBe(
		JSON.parse(legacy.files['.automerge/config.json']).projections.table.url
	);
	await page.reload();
	await expect(page.getByRole('status')).toContainText('Loaded');
	await expect(page.locator('[data-digitable-kind="slot"]')).toHaveCount(2);
	await expect(page.locator('[id="legacy-slot"]')).toHaveAttribute('data-slot-rows', '2');

	await page.goto(historical);
	await expect(page.getByText('Viewing historical checkpoint · Read only')).toBeVisible();
	await expect(page.locator('[data-digitable-kind="slot"]')).toHaveCount(1);
	await expect(page.locator('[id="legacy-slot"]')).toHaveAttribute('data-slot-rows', '4');
});

test('setup creates a shared SVG document when the project has no table', async ({
	page,
	context
}) => {
	await openOpfsSeedPage(page);
	await writeOpfsFiles(page, { '/new-table/game.json': legacy.files['game.json'] });
	await useBrowserStorage(page);
	await page.goto('/app/games/new-table/setup?e2e');
	await expect(page.getByRole('status')).toContainText('Loaded');
	const peer = await context.newPage();
	await peer.goto('/app/games/new-table/setup?e2e');
	await expect(peer.getByRole('status')).toContainText('Loaded');
	await page.getByRole('button', { name: 'Add slot' }).click();
	await page.getByLabel('Slot layout').selectOption('grid');
	await page.getByLabel('Slot grid rows').fill('3');
	await expect(peer.locator('[data-digitable-kind="slot"]')).toHaveAttribute('data-slot-rows', '3');
	await expect(page.getByRole('status')).toContainText('Autosaved');
	expect(await readOpfsText(page, '/new-table/setup/table.svg')).toContain(
		'data-svg-table-node-id'
	);
});
