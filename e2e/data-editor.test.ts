import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
	openOpfsSeedPage,
	opfsEntryExists,
	readOpfsText,
	seedProjectFiles,
	useBrowserStorage,
	writeOpfsFiles,
	writeOpfsText
} from './helpers/opfs';

let dataEditorContext: BrowserContext | null = null;
let dataEditorPage: Page | null = null;

async function seedDataEditorProjects(
	page: Page,
	projects = [
		'spreadsheet-smoke',
		'pixi-play-single-card',
		'pixi-play-smoke',
		'pixi-play-three-card'
	]
) {
	await openOpfsSeedPage(page);
	for (const project of projects) {
		if (project !== 'spreadsheet-smoke') {
			await seedProjectFiles(page, project);
			continue;
		}
		// Spreadsheet semantics need editable fields and rows, not the western artwork library.
		await writeOpfsFiles(page, {
			'/spreadsheet-smoke/game.json': JSON.stringify({
				name: 'Spreadsheet Smoke',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Small project owned by the spreadsheet tests.',
				tags: ['E2E']
			}),
			'/spreadsheet-smoke/components/western/front.svg':
				'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="white"/><text id="text1" x="5" y="20">Card</text></svg>',
			'/spreadsheet-smoke/components/western/back.svg':
				'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="blue"/><text id="text1" x="5" y="20">Back</text></svg>',
			'/spreadsheet-smoke/components/western/data.csv':
				'id,text1\nfirst,First card\nsecond,Second card\nthird,Third card\n'
		});
	}
	await useBrowserStorage(page);
	for (const project of projects) {
		await expect(page.getByRole('main').getByText(project, { exact: true })).toBeVisible();
	}
}

function dataEditorTest(name: string, run: (page: Page) => Promise<void>) {
	test(name, async () => {
		if (!dataEditorPage) throw new Error('Data editor page was not initialized');
		await run(dataEditorPage);
	});
}

function deckCreationTest(name: string, run: (page: Page) => Promise<void>) {
	test(name, async ({ page }) => {
		// Modal workflows own their page and project; editor scenarios reuse the mounted page.
		await seedDataEditorProjects(page, ['spreadsheet-smoke']);
		await page.goto('/app/games/spreadsheet-smoke');
		await expect(page.getByRole('textbox', { name: 'Game Name' })).toHaveValue('Spreadsheet Smoke');
		await run(page);
	});
}

async function openDataEditor(page: Page, project = 'spreadsheet-smoke') {
	const path = `/app/games/${project}/decks/western/data`;
	const current = new URL(page.url()).pathname;
	if (current !== path) {
		if (current.startsWith(`/app/games/${project}/`)) {
			const decks = page.getByRole('button', { name: 'Decks', exact: true });
			if ((await decks.getAttribute('aria-expanded')) !== 'true') await decks.click();
			await page.getByRole('button', { name: 'More for western', exact: true }).click();
			await page.getByRole('menuitem', { name: 'Spreadsheet', exact: true }).click();
		} else {
			await page.goto(path);
		}
	}
	await expect(page).toHaveURL(new RegExp(`${path}$`));
	await expect(page.getByRole('toolbar', { name: 'Spreadsheet editor toolbar' })).toBeVisible({
		timeout: 30000
	});
}

async function openSingleCardDataEditor(page: Page) {
	await openDataEditor(page, 'pixi-play-single-card');
}

async function spreadsheetHeaders(page: Page) {
	return page.locator('#spreadsheet').evaluate((root) =>
		Array.from(root.querySelectorAll('thead td'))
			.map((cell) => cell.textContent?.trim() ?? '')
			.filter(Boolean)
	);
}

function cardPreview(page: Page, name: string) {
	return page.locator('main svg').filter({ hasText: name }).first();
}

async function dataCell(page: Page, header: string, row = 0) {
	const headers = await spreadsheetHeaders(page);
	const index = headers.indexOf(header);
	expect(index, `Missing spreadsheet header: ${header}`).toBeGreaterThanOrEqual(0);
	return page.locator(`#spreadsheet tbody tr:nth-child(${row + 1}) > td:nth-child(${index + 2})`);
}

async function imageHref(page: Page, id: string) {
	return page
		.locator(`main svg image#${id}`)
		.first()
		.evaluate((image) => {
			const svgImage = image as SVGImageElement;
			return svgImage.getAttribute('href') ?? svgImage.getAttribute('xlink:href') ?? '';
		});
}

async function imageHrefText(page: Page, id: string) {
	const href = await imageHref(page, id);
	return page.evaluate(async (href) => fetch(href).then((response) => response.text()), href);
}

async function openSingleCardImageEditor(page: Page) {
	await openSingleCardDataEditor(page);
	await expect.poll(() => spreadsheetHeaders(page)).toContain('portrait');
}

async function removeOpfsFile(page: Page, sourcePath: string) {
	await page.evaluate(async (sourcePath) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();
		const parts = sourcePath.replace(/^\/+/, '').split('/').filter(Boolean);
		const fileName = parts.pop();
		if (!fileName) return;

		let dir = root;
		for (const part of parts) {
			dir = await dir.getDirectoryHandle(part);
		}
		await dir.removeEntry(fileName).catch(() => {});
	}, sourcePath);
}

async function openNewDeckDialog(page: Page) {
	const decks = page.getByRole('button', { name: 'Decks', exact: true });
	await expect(async () => {
		if ((await decks.getAttribute('aria-expanded')) !== 'true') await decks.click();
		await page
			.locator('[data-sidebar="content"]')
			.getByRole('button', { name: 'New' })
			.click({ timeout: 2000 });
	}).toPass({ timeout: 10_000 });
}

test('shows collaborators over card previews', async ({ browser }, testInfo) => {
	const context = await browser.newContext({
		baseURL: testInfo.project.use.baseURL as string | undefined
	});
	const page = await context.newPage();
	const peer = await context.newPage();
	try {
		await seedDataEditorProjects(page, ['pixi-play-single-card']);
		await Promise.all([openSingleCardDataEditor(page), openSingleCardDataEditor(peer)]);
		const preview = page.locator('[data-card-previews] svg').first();
		const peerPreview = peer.locator('[data-card-previews] svg').first();
		await Promise.all([expect(preview).toBeVisible(), expect(peerPreview).toBeVisible()]);
		const box = await preview.boundingBox();
		if (!box) throw new Error('Card preview was not visible');

		await page.mouse.move(box.x + 5, box.y + 5);
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
		const cursor = peer.getByLabel('Collaborator cursor');
		await expect(cursor).toBeVisible({ timeout: 10_000 });
		await expect(cursor).toHaveAttribute('data-presence-region', 'card-previews');

		await peer.getByRole('button', { name: 'Decks' }).click();
		await expect(
			peer.locator('a[href$="/decks/western/editor"]').getByLabel('Collaborator is viewing western')
		).toBeVisible({ timeout: 10_000 });
	} finally {
		await context.close();
	}
});

test.describe.serial('data editor', () => {
	test.beforeAll(async ({ browser }, testInfo) => {
		dataEditorContext = await browser.newContext({
			baseURL: testInfo.project.use.baseURL as string | undefined
		});
		dataEditorPage = await dataEditorContext.newPage();
		await seedDataEditorProjects(dataEditorPage);
	});

	test.afterAll(async () => {
		await dataEditorContext?.close();
		dataEditorContext = null;
		dataEditorPage = null;
	});

	dataEditorTest('insert rows in spreadsheet editor', async (page) => {
		await openDataEditor(page);
		await (await dataCell(page, 'text1')).dblclick();
		await page.getByRole('textbox').fill('wow!');
		await expect(cardPreview(page, 'wow!')).toBeVisible();
		await page.getByRole('cell', { name: '1', exact: true }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Delete selected rows' }).click();
		await expect(cardPreview(page, 'wow!')).not.toBeVisible();

		await page.getByRole('cell', { name: '1', exact: true }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Insert a new row after' }).click();

		await page.getByRole('cell', { name: '1', exact: true }).click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Insert a new row before' }).click();
	});

	dataEditorTest('generated fallback spreadsheet data is saved to csv', async (page) => {
		const frontSvg = await readOpfsText(page, '/pixi-play-smoke/components/western/front.svg');
		const expectedColumn = frontSvg.match(/<text\b[^>]*\bid="([^"]+)"/)?.[1];
		expect(expectedColumn).toBeTruthy();

		await removeOpfsFile(page, '/pixi-play-smoke/components/western/data.csv');
		await expect(await opfsEntryExists(page, '/pixi-play-smoke/components/western/data.csv')).toBe(
			false
		);

		await page.goto('/app/games/pixi-play-smoke/decks/western/data');
		await expect(page).toHaveURL(/\/app\/games\/pixi-play-smoke\/decks\/western\/data/);
		await expect.poll(() => spreadsheetHeaders(page)).toContain(expectedColumn);
		await expect(page.getByText('Saved')).toBeVisible();

		await expect
			.poll(() => opfsEntryExists(page, '/pixi-play-smoke/components/western/data.csv'))
			.toBe(true);
		const csv = await readOpfsText(page, '/pixi-play-smoke/components/western/data.csv');
		expect(csv).toContain('id');
		expect(csv).toContain(expectedColumn);
		await expect(page.locator('#spreadsheet .jss_worksheet')).toHaveCount(1);

		await (await dataCell(page, expectedColumn!)).dblclick();
		await page.getByRole('textbox').fill('generated sheet still works');
		await page.keyboard.press('Enter');
		await expect(cardPreview(page, 'generated sheet still works')).toBeVisible();
		await expect
			.poll(async () => readOpfsText(page, '/pixi-play-smoke/components/western/data.csv'))
			.toContain('generated sheet still works');
	});

	dataEditorTest('spreadsheet editor toolbar opens layout editor', async (page) => {
		await openDataEditor(page);

		const toolbar = page.getByRole('toolbar', { name: 'Spreadsheet editor toolbar' });
		await toolbar.getByRole('button', { name: 'Back' }).click();
		await expect(toolbar.getByRole('button', { name: 'Front' })).toBeVisible();

		await page.getByRole('link', { name: 'Layout' }).click();
		await expect(page).toHaveURL(/\/app\/games\/spreadsheet-smoke\/decks\/western\/editor/);
		const layoutToolbar = page.getByRole('toolbar', { name: 'Layout editor toolbar' });
		await expect(layoutToolbar.getByRole('button', { name: 'Front' })).toBeVisible();

		await page.getByRole('link', { name: 'Spreadsheet' }).click();
		await expect(page).toHaveURL(/\/app\/games\/spreadsheet-smoke\/decks\/western\/data/);
		await expect(toolbar.getByRole('button', { name: 'Front' })).toBeVisible();
	});

	dataEditorTest('appends missing svg columns after csv columns', async (page) => {
		// Close the mounted editor before restoring its source files for this scenario.
		await page.goto('/app/games');
		const frontPath = '/spreadsheet-smoke/components/western/front.svg';
		const dataPath = '/spreadsheet-smoke/components/western/data.csv';
		const frontSvg = await readOpfsText(page, frontPath);
		const dataCsv = await readOpfsText(page, dataPath);

		try {
			const svgWithExtraField = frontSvg.replace(
				'</svg>',
				'<text id="late_svg_field" x="5" y="5">Late Field</text>\n</svg>'
			);
			await writeOpfsText(page, frontPath, svgWithExtraField);

			await page.getByRole('main').getByText('spreadsheet-smoke').click();
			await page.getByRole('button', { name: 'Decks' }).click();
			await page.getByRole('link', { name: 'western', exact: true }).click();
			await page.getByRole('link', { name: 'Spreadsheet' }).click();

			await expect.poll(() => spreadsheetHeaders(page)).toContain('late_svg_field');
			const headers = await spreadsheetHeaders(page);
			expect(headers.indexOf('late_svg_field')).toBeGreaterThan(headers.indexOf('text1'));
		} finally {
			await page.goto('/app/games');
			await writeOpfsText(page, frontPath, frontSvg);
			await writeOpfsText(page, dataPath, dataCsv);
		}
	});

	dataEditorTest('editing data shows save state and persists after navigation', async (page) => {
		await openDataEditor(page);

		await (await dataCell(page, 'text1')).dblclick();
		await page.getByRole('textbox').fill('persisted e2e value');
		await page.keyboard.press('Enter');

		await expect(page.getByText('Saving')).toBeVisible();
		await expect(page.getByText('Saved')).toBeVisible({ timeout: 15_000 });
		await expect(cardPreview(page, 'persisted e2e value')).toBeVisible();

		await page.getByRole('link', { name: 'Layout', exact: true }).click();
		await expect(page).toHaveURL(/\/app\/games\/spreadsheet-smoke\/decks\/western\/editor/);
		await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible({
			timeout: 15000
		});
		await openDataEditor(page);
		await expect(cardPreview(page, 'persisted e2e value')).toBeVisible();
		await page.reload();
		await expect(cardPreview(page, 'persisted e2e value')).toBeVisible();
	});

	dataEditorTest('image column edits update preview and persist after navigation', async (page) => {
		await openSingleCardImageEditor(page);

		const headers = await spreadsheetHeaders(page);
		expect(headers).toContain('portrait');

		await (await dataCell(page, 'portrait')).dblclick();
		await page.getByRole('textbox').fill('portrait.svg');
		await page.keyboard.press('Enter');

		await expect(page.getByText('Saved')).toBeVisible();
		await expect.poll(() => imageHref(page, 'portrait')).toMatch(/^blob:/);

		await page.getByRole('link', { name: 'Layout', exact: true }).click();
		await expect(page).toHaveURL(/\/app\/games\/pixi-play-single-card\/decks\/western\/editor/);
		await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible({
			timeout: 15000
		});
		await openSingleCardDataEditor(page);

		await expect.poll(() => imageHref(page, 'portrait')).toMatch(/^blob:/);
		const savedCsv = await readOpfsText(page, '/pixi-play-single-card/components/western/data.csv');
		expect(savedCsv).toContain('portrait.svg');
	});

	dataEditorTest(
		'image picker lists project images and fills a selected image cell',
		async (page) => {
			await openSingleCardImageEditor(page);

			await (await dataCell(page, 'portrait')).click();
			await page.getByRole('button', { name: 'Select Image' }).click();

			await expect(page.getByRole('button', { name: /portrait\.svg/ })).toBeVisible();
			await expect(page.getByText('notes.txt')).not.toBeVisible();
			await page.getByRole('button', { name: /portrait\.svg/ }).dblclick();

			await expect(await dataCell(page, 'portrait')).toContainText('portrait.svg');
			await expect.poll(() => imageHref(page, 'portrait')).toMatch(/^blob:/);
		}
	);

	dataEditorTest(
		'image upload writes to assets uploads and fills the selected image cell',
		async (page) => {
			await openSingleCardImageEditor(page);

			await (await dataCell(page, 'portrait')).click();
			await page.getByRole('button', { name: 'Select Image' }).click();
			await page.locator('input[type="file"]').setInputFiles({
				name: 'Uploaded Portrait.svg',
				mimeType: 'image/svg+xml',
				buffer: Buffer.from(
					'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="blue"/></svg>'
				)
			});

			await expect(await dataCell(page, 'portrait')).toContainText('uploads/Uploaded-Portrait.svg');
			await expect.poll(() => imageHref(page, 'portrait')).toMatch(/^blob:/);
			await expect
				.poll(() =>
					opfsEntryExists(page, '/pixi-play-single-card/assets/uploads/Uploaded-Portrait.svg')
				)
				.toBe(true);
			const uploaded = await readOpfsText(
				page,
				'/pixi-play-single-card/assets/uploads/Uploaded-Portrait.svg'
			);
			expect(uploaded).toContain('<circle');
		}
	);

	dataEditorTest('flipped cards use back-prefixed image column values', async (page) => {
		for (const side of ['front', 'back']) {
			const path = `/pixi-play-three-card/components/western/${side}.svg`;
			const svg = await readOpfsText(page, path);
			await writeOpfsText(
				page,
				path,
				svg.replace(
					'</svg>',
					'<image id="background" href="../../assets/front-bg.svg" width="63" height="88"/>\n</svg>'
				)
			);
		}
		await writeOpfsText(
			page,
			'/pixi-play-three-card/assets/front-bg.svg',
			'<svg xmlns="http://www.w3.org/2000/svg"><title>front-bg-marker</title></svg>'
		);
		await writeOpfsText(
			page,
			'/pixi-play-three-card/assets/back-bg.svg',
			'<svg xmlns="http://www.w3.org/2000/svg"><title>back-bg-marker</title></svg>'
		);
		const csv = await readOpfsText(page, '/pixi-play-three-card/components/western/data.csv');
		const [headerLine, firstRowLine, ...rest] = csv.split(/\r?\n/);
		const headers = headerLine.split(',');
		const firstRow = firstRowLine.split(',');
		headers.push('background', 'back_background');
		firstRow.push('front-bg.svg', 'back-bg.svg');
		await writeOpfsText(
			page,
			'/pixi-play-three-card/components/western/data.csv',
			[headers.join(','), firstRow.join(','), ...rest].join('\n')
		);

		await page.goto('/app/games/pixi-play-three-card/decks/western/data');
		await expect(page).toHaveURL(/\/app\/games\/pixi-play-three-card\/decks\/western\/data/);
		await expect.poll(() => imageHrefText(page, 'background')).toContain('front-bg-marker');

		await page.getByRole('button', { name: 'Back' }).click();
		await expect.poll(() => imageHrefText(page, 'background')).toContain('back-bg-marker');
	});

	dataEditorTest('append buttons add one row and one column', async (page) => {
		await openDataEditor(page);

		await expect(page.locator('#spreadsheet tbody tr').first()).toBeVisible();
		const rowsBefore = await page.locator('#spreadsheet tbody tr').count();
		const headersBefore = await spreadsheetHeaders(page);

		await page.getByRole('button', { name: 'Append row' }).click();
		await expect(page.locator('#spreadsheet tbody tr')).toHaveCount(rowsBefore + 1);

		await page.getByRole('button', { name: 'Append column' }).click();
		await expect.poll(() => spreadsheetHeaders(page)).toHaveLength(headersBefore.length + 1);
	});
});

test.describe('deck creation', () => {
	deckCreationTest(
		'creating decks resets the form and accepts decimal comma dimensions',
		async (page) => {
			await openNewDeckDialog(page);

			await page.getByPlaceholder('deck name').fill('comma_one');
			await page.getByPlaceholder('width').fill('55,9');
			await page.getByPlaceholder('height').fill('87,1');
			await page.getByRole('button', { name: 'Create new deck' }).click();
			await expect(page).toHaveURL(/\/app\/games\/spreadsheet-smoke\/decks\/comma_one\/editor/, {
				timeout: 15_000
			});

			await openNewDeckDialog(page);
			await expect(page.getByPlaceholder('deck name')).toHaveValue('');
			await page.getByPlaceholder('deck name').fill('comma_two');
			await page.getByPlaceholder('width').fill('41');
			await page.getByPlaceholder('height').fill('63');
			await page.getByRole('button', { name: 'Create new deck' }).click();
			await expect(page).toHaveURL(/\/app\/games\/spreadsheet-smoke\/decks\/comma_two\/editor/, {
				timeout: 15_000
			});

			await expect
				.poll(() => opfsEntryExists(page, '/spreadsheet-smoke/components/comma_one/front.svg'))
				.toBe(true);
			await expect
				.poll(() => opfsEntryExists(page, '/spreadsheet-smoke/components/comma_two/front.svg'))
				.toBe(true);
			const firstFront = await readOpfsText(
				page,
				'/spreadsheet-smoke/components/comma_one/front.svg'
			);
			expect(firstFront).toContain('viewBox="0 0 55.9 87.1"');
			const secondFront = await readOpfsText(
				page,
				'/spreadsheet-smoke/components/comma_two/front.svg'
			);
			expect(secondFront).toContain('viewBox="0 0 41 63"');
		}
	);

	for (const deck of [
		{
			title: 'creates a pre-made French playing card deck',
			name: 'french_builtin',
			preset: 'French playing cards',
			asset: 'french-playing-cards/ace_of_spades.png',
			values: ['card_face', 'ace_of_spades.png'],
			rows: 55
		},
		{
			title: 'creates a generated number and color deck',
			name: 'numbers_builtin',
			preset: 'Number and color deck',
			asset: 'number-color/red_1.svg',
			values: ['Red 1', 'Yellow 13'],
			rows: 53
		},
		{
			title: 'creates a pre-made French Tarot deck',
			name: 'tarot_builtin',
			preset: 'French Tarot',
			asset: 'french-tarot/tarot_trump_21.svg',
			values: ['tarot_group', 'tarot_fool.svg'],
			rows: 79
		}
	]) {
		// Before batched project sync, one Chromium worker: 15.6–28.0 s per preset, including setup.
		deckCreationTest(deck.title, async (page) => {
			// Sets the 60 s test limit; no separate timing.
			test.setTimeout(60000);
			// 1.53–1.66 s — wait for Decks and open the New Deck dialog.
			await openNewDeckDialog(page);
			// 235–362 ms — open the deck type menu.
			await page.getByRole('button', { name: 'Blank deck' }).click();
			// 156–250 ms — switch to pre-made decks.
			await page.getByRole('option', { name: 'Pre-made deck' }).click();
			// No separate timing for the condition; French playing cards skips both clicks.
			if (deck.preset !== 'French playing cards') {
				// 63–194 ms — open the preset picker.
				await page.getByRole('button', { name: 'French playing cards' }).click();
				// 188–272 ms — select the number and color or Tarot preset.
				await page.getByRole('option', { name: deck.preset }).click();
			}
			// 15–62 ms — fill the deck name.
			await page.getByPlaceholder('deck name').fill(deck.name);
			// 94–261 ms — click Create new deck.
			const submitted = performance.now();
			await page.getByRole('button', { name: 'Create new deck' }).click();
			// 2.39–4.54 s — wait for the spreadsheet URL after submitting.
			const url = new RegExp(`/app/games/spreadsheet-smoke/decks/${deck.name}/data$`);
			await page.waitForURL(url, { waitUntil: 'commit', timeout: 30000 });
			// Previously 7.19–16.29 s. Editing should be possible while assets are being written.
			const opened = performance.now();
			await expect(page).toHaveURL(url);
			await expect(page.getByRole('toolbar', { name: 'Spreadsheet editor toolbar' })).toBeVisible({
				timeout: 5000
			});
			await expect(page.locator('#spreadsheet tbody tr')).toHaveCount(deck.rows - 1);
			const ready = performance.now();
			await expect(page.locator('main svg image').first()).toBeVisible();
			await expect(page.locator('main svg image[href^="blob:"]')).toHaveCount(deck.rows - 1);
			const linked = performance.now();
			// 10–57 ms — verify the new deck is visible in the sidebar.
			await expect(page.getByRole('link', { name: deck.name, exact: true })).toBeVisible();
			// 19–93 ms — verify the front SVG exists in browser storage.
			await expect
				.poll(() => opfsEntryExists(page, `/spreadsheet-smoke/components/${deck.name}/front.svg`))
				.toBe(true);
			// 15–207 ms — verify the preset asset exists in browser storage.
			await expect
				.poll(() => opfsEntryExists(page, `/spreadsheet-smoke/assets/premade-decks/${deck.asset}`))
				.toBe(true);
			// 4–142 ms — read the saved CSV from browser storage.
			const data = await readOpfsText(page, `/spreadsheet-smoke/components/${deck.name}/data.csv`);
			test.info().annotations.push({
				type: 'benchmark',
				description: `${deck.name}: click to URL ${Math.round(opened - submitted)}ms; from URL to rows ${Math.round(ready - opened)}ms, all preview links ${Math.round(linked - opened)}ms, sampled files ${Math.round(performance.now() - opened)}ms`
			});
			// 0–2 ms per assertion — check the expected CSV values.
			for (const value of deck.values) expect(data).toContain(value);
			// 0–3 ms — check the CSV row count.
			expect(data.trimEnd().split('\n')).toHaveLength(deck.rows);
		});
	}
});
