import { expect, test, type Page } from '@playwright/test';
import { signUp } from './helpers/auth';
import { joinProject, readDeckMembers } from './helpers/collaboration';
import {
	openOpfsSeedPage,
	opfsEntryExists,
	readOpfsText,
	useBrowserStorage,
	writeOpfsFiles
} from './helpers/opfs';

test.setTimeout(90_000);

const svg =
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect id="original-card" width="100" height="100"/></svg>';

async function openProject(page: Page, project: string) {
	await page.goto(`/app/games/${project}`);
	await expect(page.getByText('Edit Board Game')).toBeVisible();
	await page.getByRole('button', { name: 'Decks', exact: true }).click();
}

async function seed(page: Page, project: string) {
	await openOpfsSeedPage(page);
	await writeOpfsFiles(page, {
		[`/${project}/game.json`]: JSON.stringify({
			name: project,
			minPlayers: 1,
			maxPlayers: 4,
			description: 'Deletion fixture',
			tags: []
		}),
		[`/${project}/components/cards/front.svg`]: svg,
		[`/${project}/components/cards/back.svg`]: svg,
		[`/${project}/components/cards/notes.txt`]: 'Keep these notes'
	});
	await useBrowserStorage(page);
	await openProject(page, project);
}

async function createDeck(page: Page, project: string) {
	await page.getByRole('button', { name: 'New', exact: true }).click();
	await page.getByPlaceholder('deck name').fill('cards');
	await page.getByRole('button', { name: 'Create new deck' }).click();
	await expect(page).toHaveURL(new RegExp(`/app/games/${project}/decks/cards/editor`));
	await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible({
		timeout: 15_000
	});
}

async function deleteDeck(page: Page) {
	await page.getByRole('button', { name: 'More for cards', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
}

test('reuses a deleted deck name across reloads and queued edits while preserving extra files', async ({
	page,
	context
}) => {
	const project = 'deck-pending-save';
	await seed(page, project);
	const original = await readDeckMembers(page, project, 'cards');
	const peer = await context.newPage();
	await peer.goto(`/app/games/${project}/decks/cards/editor?e2e`);
	await expect(peer.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
	await peer.waitForFunction(() =>
		Boolean((window as Window & { __svgEditorApi?: unknown }).__svgEditorApi)
	);
	await peer.getByRole('button', { name: 'Decks', exact: true }).click();
	const peerDeck = peer.locator('a[href$="/decks/cards/editor"]');
	await expect(peerDeck).toBeVisible();
	await page.getByRole('button', { name: 'More for cards', exact: true }).click();
	// Use the editor's existing E2E API to make a real Automerge edit immediately
	// before deletion, while its filesystem projection is still queued.
	await peer.evaluate(() => {
		const editor = (
			window as Window & {
				__svgEditorApi: {
					insertSvgElement(data: {
						element: string;
						attr: Record<string, string | number>;
					}): string | null;
				};
			}
		).__svgEditorApi;
		editor.insertSvgElement({
			element: 'circle',
			attr: { id: 'queued-old-edit', cx: 20, cy: 20, r: 10 }
		});
	});
	await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
	// The deleting tab is already on the project page. Wait for the root
	// change to reach the editing tab and the projection before reloading.
	await expect(peerDeck).toHaveCount(0);
	await expect.poll(() => readDeckMembers(page, project, 'cards')).toHaveLength(0);
	await openProject(page, project);
	await createDeck(page, project);
	await expect(peerDeck).toBeVisible();
	await expect.poll(async () => (await readDeckMembers(page, project, 'cards')).length).toBe(2);
	const replacement = await readDeckMembers(page, project, 'cards');
	expect(replacement.every(([id]) => !original.some(([previous]) => previous === id))).toBe(true);
	// Reopening the editing tab drains its old session and exercises shared-disk recovery.
	await openProject(peer, project);
	await peer.locator('a[href$="/decks/cards/editor"]').click();
	await expect(peer.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
	expect(await readOpfsText(page, `/${project}/components/cards/front.svg`)).not.toContain(
		'queued-old-edit'
	);
	expect(await readOpfsText(page, `/${project}/components/cards/notes.txt`)).toBe(
		'Keep these notes'
	);
	await openProject(page, project);
	await page.locator('a[href$="/decks/cards/editor"]').click();
	await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
	expect((await readDeckMembers(page, project, 'cards')).map(([id]) => id).sort()).toEqual(
		replacement.map(([id]) => id).sort()
	);
});

for (const mode of ['delete', 'replacement', 'rename']) {
	test(`recovers offline deck edits after a shared ${mode}`, async ({ browser }, info) => {
		const baseURL = info.project.use.baseURL as string;
		const owner = await browser.newContext({ baseURL });
		const peer = await browser.newContext({ baseURL });
		try {
			await signUp(owner.request, 'Deck owner');
			await signUp(peer.request, 'Deck peer');
			const first = await owner.newPage();
			const second = await peer.newPage();
			const project = `deck-shared-${Date.now()}`;
			await seed(first, project);
			await joinProject(first, second, 'deck-joined');
			await expect
				.poll(() => opfsEntryExists(second, '/deck-joined/components/cards/front.svg'))
				.toBe(true);
			await expect
				.poll(() => opfsEntryExists(second, '/deck-joined/components/cards/back.svg'))
				.toBe(true);
			const original = await readDeckMembers(second, 'deck-joined', 'cards');
			await openOpfsSeedPage(second);
			if (mode !== 'rename') await deleteDeck(first);
			if (mode === 'rename') {
				await first.getByRole('button', { name: 'More for cards', exact: true }).click();
				await first.getByRole('menuitem', { name: 'Rename', exact: true }).click();
				await first.getByRole('textbox', { name: 'Deck name' }).fill('renamed');
				await first.getByRole('button', { name: 'Rename deck' }).click();
				await expect
					.poll(() => opfsEntryExists(first, `/${project}/components/renamed/front.svg`))
					.toBe(true);
				await openProject(first, project);
			}
			if (mode === 'replacement') {
				await createDeck(first, project);
				await openProject(first, project);
			}
			await writeOpfsFiles(second, {
				'/deck-joined/components/cards/front.svg': svg.replace('original-card', 'offline-edit'),
				'/deck-joined/components/cards/data.csv': 'id,name\nnew-card,Offline addition\n'
			});
			await openProject(second, 'deck-joined');
			if (mode === 'rename') {
				await expect(async () => {
					expect(await readOpfsText(second, '/deck-joined/components/renamed/front.svg')).toContain(
						'offline-edit'
					);
					expect(await readOpfsText(first, `/${project}/components/renamed/front.svg`)).toContain(
						'offline-edit'
					);
				}).toPass({ timeout: 10_000 });
			}
			await expect
				.poll(async () =>
					second.evaluate(async () => {
						const root = await navigator.storage.getDirectory();
						const project = await root.getDirectoryHandle('deck-joined');
						const metadata = await (
							await project.getDirectoryHandle('.automerge')
						).getDirectoryHandle('v3');
						const contents: string[] = [];
						async function walk(dir: FileSystemDirectoryHandle) {
							for await (const entry of dir.values()) {
								if (entry.kind === 'directory') await walk(entry);
								if (entry.kind === 'file') contents.push(await (await entry.getFile()).text());
							}
						}
						try {
							await walk(await metadata.getDirectoryHandle('recovery'));
						} catch {
							return [];
						}
						return contents;
					})
				)
				.toEqual(
					expect.arrayContaining([
						expect.stringContaining('offline-edit'),
						expect.stringContaining('Offline addition')
					])
				);
			if (mode !== 'replacement') await createDeck(second, 'deck-joined');
			if (mode === 'replacement') {
				await second.getByRole('link', { name: 'cards', exact: true }).click();
				await expect(second.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
			}
			// Each side resolves its own two linked SVG documents before it
			// publishes their projections. Don't capture a partial baseline.
			await expect(async () => {
				const local = await readDeckMembers(second, 'deck-joined', 'cards');
				const remote = await readDeckMembers(first, project, 'cards');
				expect(local).toHaveLength(2);
				expect(remote.map(([, file]) => file.url).sort()).toEqual(
					local.map(([, file]) => file.url).sort()
				);
			}).toPass({ timeout: 15_000 });
			expect(
				(await readDeckMembers(first, project, 'cards')).every(
					([id]) => !original.some(([previous]) => previous === id)
				)
			).toBe(true);
			await expect(async () => {
				expect(await readOpfsText(first, `/${project}/components/cards/front.svg`)).not.toContain(
					'original-card'
				);
			}).toPass({ timeout: 10_000 });
			await openProject(first, project);
			await expect(first.getByRole('link', { name: 'cards', exact: true })).toHaveCount(1);
		} finally {
			await Promise.all([owner.close(), peer.close()]);
		}
	});
}

for (const operation of ['delete', 'rename']) {
	test(`finishes interrupted ${operation} cleanup after reopening before reusing the deck name`, async ({
		page
	}) => {
		const project = 'deck-interrupted-cleanup';
		await seed(page, project);
		const original = await readDeckMembers(page, project, 'cards');
		// An actual exclusive OPFS handle makes unlink fail, just as a busy external editor can.
		await page.evaluate(async (project) => {
			const worker = new Worker(
				URL.createObjectURL(
					new Blob(
						[
							`
			self.onmessage = async ({ data: project }) => {
				try {
					let dir = await navigator.storage.getDirectory();
					for (const part of [project, 'components', 'cards']) dir = await dir.getDirectoryHandle(part);
					const file = await dir.getFileHandle('front.svg');
					self.locked = await file.createSyncAccessHandle();
					self.postMessage('locked');
				} catch (error) { self.postMessage(String(error)); }
			};
		`
						],
						{ type: 'text/javascript' }
					)
				)
			);
			await new Promise<void>((resolve, reject) => {
				worker.onmessage = ({ data }) => (data === 'locked' ? resolve() : reject(new Error(data)));
				worker.onerror = reject;
				worker.postMessage(project);
			});
		}, project);
		const failed =
			operation === 'delete'
				? page.waitForEvent('console', {
						predicate: (message) =>
							message.type() === 'error' && message.text().includes('synchronize')
					})
				: undefined;
		if (operation === 'delete') await deleteDeck(page);
		if (operation === 'rename') {
			await page.getByRole('button', { name: 'More for cards', exact: true }).click();
			await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
			await page.getByRole('textbox', { name: 'Deck name' }).fill('renamed');
			await page.getByRole('button', { name: 'Rename deck' }).click();
			await expect(page.getByRole('link', { name: 'renamed', exact: true })).toBeVisible();
			await expect
				.poll(() =>
					page.evaluate(
						async () =>
							(await navigator.locks.query()).held?.some((lock) =>
								lock.name?.startsWith('digitable-automerge:')
							) ?? false
					)
				)
				.toBe(false);
		}
		await failed;
		// The old baseline must remain durable until file cleanup has actually succeeded.
		expect((await readDeckMembers(page, project, 'cards')).map(([id]) => id).sort()).toEqual(
			original.map(([id]) => id).sort()
		);
		// Leaving the document also terminates its worker and releases the real file lock.
		await openOpfsSeedPage(page);
		await openProject(page, project);
		await createDeck(page, project);
		await expect
			.poll(() => readOpfsText(page, `/${project}/components/cards/front.svg`))
			.not.toContain('original-card');
		expect(await readOpfsText(page, `/${project}/components/cards/notes.txt`)).toBe(
			'Keep these notes'
		);
		if (operation === 'rename') {
			await expect
				.poll(() => readOpfsText(page, `/${project}/components/renamed/front.svg`))
				.toContain('original-card');
		}
	});
}
