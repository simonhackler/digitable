import { expect, test, type Page } from '@playwright/test';
import {
	openOpfsSeedPage,
	readOpfsText,
	saveOpfsStoragePreference,
	seedProjectFiles,
	writeOpfsText
} from './helpers/opfs';

const project = 'pixi-play-single-card';

async function openRules(page: Page) {
	await page.goto(`/app/games/${project}/rules`);
	await expect(page.getByRole('textbox', { name: 'Game rules editor' })).toBeVisible({
		timeout: 10_000
	});
}

test('rules synchronize, project to markdown and show route-scoped collaborators', async ({
	page,
	context
}) => {
	await test.step('seed a small real project with minimal markdown', async () => {
		await openOpfsSeedPage(page);
		await seedProjectFiles(page, project, { includeFileAssets: true });
		await writeOpfsText(
			page,
			`/${project}/rules.md`,
			'# Rules\n\n## 1. Components\n\nOne card.\n\n---\n'
		);
		await saveOpfsStoragePreference(page);
	});
	const peer = await context.newPage();
	const otherRoute = await context.newPage();
	try {
		await Promise.all([
			page.setViewportSize({ width: 1280, height: 720 }),
			peer.setViewportSize({ width: 800, height: 600 })
		]);
		await Promise.all([openRules(page), openRules(peer)]);
		const editor = page.getByRole('textbox', { name: 'Game rules editor' });
		const peerEditor = peer.getByRole('textbox', { name: 'Game rules editor' });

		await test.step('synchronize typing and project rich text to real markdown', async () => {
			const rules = 'Live collaborative rules';
			await expect(editor).toContainText('1. Components');
			await editor.press('Control+End');
			await editor.press('Enter');
			await editor.pressSequentially(rules);
			await expect(peerEditor).toContainText(rules, { timeout: 10_000 });
			await expect.poll(() => readOpfsText(page, `/${project}/rules.md`)).toContain(rules);
			expect(await readOpfsText(page, `/${project}/rules.md`)).toContain('---');
			await editor.press('Control+Shift+ArrowLeft');
			await page
				.getByRole('toolbar', { name: 'Markdown editor toolbar' })
				.getByRole('button', { name: 'Bold' })
				.click();
			await expect.poll(() => readOpfsText(page, `/${project}/rules.md`)).toContain('**rules**');
		});

		await test.step('reconcile external markdown into both mounted editors', async () => {
			await writeOpfsText(page, `/${project}/rules.md`, '# Rules changed outside Digitable');
			await expect(editor).toContainText('Rules changed outside Digitable', { timeout: 10_000 });
			await expect(peerEditor).toContainText('Rules changed outside Digitable', {
				timeout: 10_000
			});
		});

		await test.step('show pointers only to collaborators on the same rules route', async () => {
			await otherRoute.goto(`/app/games/${project}`);
			await expect(otherRoute.getByRole('textbox', { name: 'Game Name' })).toBeVisible();
			const box = await editor.boundingBox();
			if (!box) throw new Error('Rules editor was not visible');
			await page.mouse.move(box.x + 10, box.y + 10);
			await page.mouse.move(box.x + box.width / 2, Math.min(box.y + box.height - 10, 700), {
				steps: 2
			});
			const remoteCursor = peer.getByLabel('Collaborator cursor');
			await expect(remoteCursor).toBeVisible({ timeout: 10_000 });
			await expect(remoteCursor).toHaveAttribute('data-presence-region', 'rules-editor');
			await expect(
				peer.getByRole('link', { name: /Rules/ }).getByLabel('Collaborator is viewing Rules')
			).toBeVisible({ timeout: 10_000 });
			await expect(otherRoute.getByLabel('Collaborator cursor')).toHaveCount(0);
		});

		await test.step('navigate to real play without mounting the collaborative cursor layer', async () => {
			await otherRoute.getByRole('link', { name: /Local Test/ }).click();
			// Play awaits a complete reconciled snapshot, unlike the metadata/rules views above.
			await expect(otherRoute.getByRole('toolbar', { name: 'Play tools' })).toBeVisible({
				timeout: 15000
			});
			await expect(otherRoute.locator('[data-collaborative-cursor-layer]')).toHaveCount(0);
			await expect(
				peer
					.getByRole('link', { name: /Local Test/ })
					.getByLabel('Collaborator is viewing Local Test')
			).toBeVisible({ timeout: 10_000 });
		});
	} finally {
		await Promise.all([peer.close(), otherRoute.close()]);
	}
});

test('creates a missing rules file through the project session', async ({ page }) => {
	await openOpfsSeedPage(page);
	await writeOpfsText(
		page,
		'/missing-rules/game.json',
		JSON.stringify({
			name: 'Missing Rules',
			minPlayers: 1,
			maxPlayers: 4,
			description: 'Minimal project for rules creation.',
			tags: [],
			digitableVersion: '0.0.1'
		})
	);
	await saveOpfsStoragePreference(page);
	await page.goto('/app/games/missing-rules/rules');
	const editor = page.getByRole('textbox', { name: 'Game rules editor' });
	await expect(editor).toBeVisible({ timeout: 20_000 });
	await editor.fill('New project rules');
	await expect
		.poll(() => readOpfsText(page, '/missing-rules/rules.md'))
		.toContain('New project rules');
});
