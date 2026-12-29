import { expect, test, type Page } from '@playwright/test';
import {
	openOpfsSeedPage,
	readOpfsText,
	saveOpfsStoragePreference,
	seedProjectFiles,
	writeOpfsText
} from './helpers/opfs';
import { pixiSlotPoint, waitForPixi } from './helpers/pixi';

type EditorWindow = Window & {
	__svgEditorApi?: { getSvg: () => string };
	__svgEditorController?: { selectTreeElement: (id: string) => void };
};

test.setTimeout(90_000);

async function openSetup(page: Page) {
	await page.goto('/app/games/western-cards/setup?e2e');
	await expect(page.getByRole('status')).toContainText('Loaded', { timeout: 15_000 });
}

test.beforeEach(async ({ page }) => {
	await openOpfsSeedPage(page);
	await seedProjectFiles(page, 'western-cards', { includeFileAssets: false });
	await writeOpfsText(
		page,
		'/western-cards/setup/table.svg',
		'<svg xmlns="http://www.w3.org/2000/svg" width="500" height="500" viewBox="0 0 500 500" data-digitable-table="true" data-preset-id="custom"><g class="layer" id="artwork"><title>Artwork</title><rect id="board-art" x="20" y="20" width="40" height="40" fill="#123456"/></g></svg>'
	);
	await saveOpfsStoragePreference(page);
	await openSetup(page);
});

test('duplicated table slots are saved and available in local play', async ({ page }) => {
	await page.getByRole('button', { name: 'Add slot' }).click();
	await page.getByLabel('Slot layout').selectOption('grid');
	await page.getByLabel('Slot grid rows').fill('4');
	await page.getByLabel('Slot grid columns').fill('1');
	const variable = page.getByLabel('Variable name');
	await variable.fill('originalRow');
	await variable.blur();
	await expect(page.getByRole('status')).toContainText('Autosaved');

	const slotIds = () =>
		page.evaluate(() => {
			const svg = (window as EditorWindow).__svgEditorApi!.getSvg();
			const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
			return Array.from(doc.querySelectorAll('[data-digitable-kind="slot"]')).map((slot) =>
				slot.getAttribute('id')!
			);
		});
	const [original] = await slotIds();
	expect(original).toBeTruthy();
	await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect.poll(slotIds).toHaveLength(2);
	const duplicate = (await slotIds()).find((id) => id !== original)!;
	expect(duplicate).toBeTruthy();
	await expect(page.getByLabel('Slot layout')).toHaveValue('grid');
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('4');
	await expect(variable).toHaveValue('');
	await variable.fill('copiedRow');
	await variable.blur();
	await expect
		.poll(() => readOpfsText(page, '/western-cards/setup/setup.generated.ts'))
		.toMatch(/originalRow: .*'grid'[\s\S]+copiedRow: .*'grid'/);
	await expect(page.getByRole('status')).toContainText('Autosaved');

	await expect
		.poll(async () => {
			const saved = await readOpfsText(page, '/western-cards/setup/table.svg');
			return page.evaluate((svg) => {
				const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
				return Array.from(doc.querySelectorAll('[data-digitable-kind="slot"]')).map((slot) =>
					slot.getAttribute('id')
				);
			}, saved);
		})
		.toEqual([original, duplicate]);

	await page.goto('/app/games/western-cards/play?e2e');
	await waitForPixi(page);
	await pixiSlotPoint(page, original);
	await pixiSlotPoint(page, duplicate);
});

test('slot inspector follows SVG undo and redo', async ({ page }) => {
	await page.getByRole('button', { name: 'Add slot' }).click();
	await page.getByLabel('Slot layout').selectOption('grid');
	await page.getByLabel('Slot grid rows').fill('4');
	const slot = page.locator('[data-digitable-kind="slot"]');
	const id = await slot.getAttribute('id');
	expect(id).toBeTruthy();

	await page.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('2');
	await page.getByRole('button', { name: 'Redo', exact: true }).click();
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('4');
	await page.getByRole('button', { name: 'Delete slot', exact: true }).click();
	await page.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect(slot).toHaveAttribute('id', id!);
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('4');

	// An edit after undo must use the restored document, not a stale inspector object.
	await page.getByLabel('Slot grid columns').fill('3');
	await expect(page.getByRole('status')).toContainText('Autosaved');
	await page.reload();
	await expect(page.getByRole('status')).toContainText('Loaded');
	await expect(slot).toHaveAttribute('data-slot-rows', '4');
	await expect(slot).toHaveAttribute('data-slot-columns', '3');
	await page.evaluate((id) => {
		(window as EditorWindow).__svgEditorController!.selectTreeElement(id!);
	}, id);
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('4');
	await expect(page.getByLabel('Slot grid columns')).toHaveValue('3');
});

test('table autosave preserves artwork and duplicated components', async ({ page }) => {
	await page.getByRole('button', { name: 'Add component', exact: true }).click();
	await page.getByRole('button', { name: /^western deck$/ }).click();
	await page.getByLabel('Component label').fill('Original deck');
	await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect(page.getByLabel('Component label')).toHaveValue('Original deck');
	await page.getByLabel('Component label').fill('Copied deck');
	await page.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect(page.getByLabel('Component label')).toHaveValue('Original deck');
	await page.getByRole('button', { name: 'Redo', exact: true }).click();
	await expect(page.getByLabel('Component label')).toHaveValue('Copied deck');
	await expect(page.getByRole('status')).toContainText('Autosaved');
	const saved = await readOpfsText(page, '/western-cards/setup/table.svg');
	expect(saved).toContain('id="board-art"');
	expect(saved).toContain('../assets/');
	expect(saved).not.toContain('data-digitable-original-href');
	expect(saved).not.toContain('data:image');
	expect(saved).not.toContain('blob:');

	await page.reload();
	await expect(page.getByRole('status')).toContainText('Loaded');
	await expect(page.locator('[id="artwork"] [id="board-art"]')).toHaveAttribute('fill', '#123456');
	const original = page.locator('[data-digitable-kind="placement"][data-label="Original deck"]');
	const copy = page.locator('[data-digitable-kind="placement"][data-label="Copied deck"]');
	await expect(original).toHaveCount(1);
	await expect(copy).toHaveCount(1);
	const id = await copy.getAttribute('id');
	await page.evaluate((id) => {
		(window as EditorWindow).__svgEditorController!.selectTreeElement(id!);
	}, id);
	await expect(page.getByLabel('Component label')).toHaveValue('Copied deck');
});

test('setup editors share live SVG changes and keep both editors usable', async ({
	page,
	context
}) => {
	const peer = await context.newPage();
	await openSetup(peer);
	await page.getByRole('button', { name: 'Add slot' }).click();
	await page.getByLabel('Slot layout').selectOption('grid');
	await page.getByLabel('Slot grid rows').fill('4');
	const slot = page.locator('[data-digitable-kind="slot"]');
	const id = await slot.getAttribute('id');
	expect(id).toBeTruthy();
	await expect(peer.locator(`[id="${id}"]`)).toHaveAttribute('data-slot-rows', '4');
	await peer.evaluate((id) => {
		(window as EditorWindow).__svgEditorController!.selectTreeElement(id!);
	}, id);
	await expect(peer.getByLabel('Slot grid rows')).toHaveValue('4');
	const nodeId = await slot.getAttribute('data-svg-table-node-id');
	await peer.getByLabel('Slot grid columns').fill('3');
	await expect(page.getByLabel('Slot grid columns')).toHaveValue('3');
	await expect(slot).toHaveAttribute('data-svg-table-node-id', nodeId!);
	await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
	await expect(peer.locator('[data-digitable-kind="slot"]')).toHaveCount(2);
	await peer.getByLabel('Slot grid rows').fill('2');
	await expect(page.locator(`[id="${id}"]`)).toHaveAttribute('data-slot-rows', '2');
	await expect(page.getByLabel('Slot grid rows')).toHaveValue('4');
	await expect
		.poll(() => readOpfsText(page, '/western-cards/setup/table.svg'))
		.toContain('data-svg-table-node-id');
	await peer.reload();
	await expect(peer.getByRole('status')).toContainText('Loaded');
	await expect(peer.locator('[data-digitable-kind="slot"]')).toHaveCount(2);
	await expect(peer.locator(`[id="${id}"]`)).toHaveAttribute('data-slot-rows', '2');
});
