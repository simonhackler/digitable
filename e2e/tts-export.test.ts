import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { seedProjectFiles, useBrowserStorage } from './helpers/opfs';

const projectName = 'tts-local-images';
const westernProjectName = 'western-cards';

const files = [
	{
		path: `${projectName}/game.json`,
		type: 'application/json',
		contents: JSON.stringify({
			name: 'TTS Local Images',
			minPlayers: 1,
			maxPlayers: 4,
			description: 'Small project for TTS export e2e coverage.',
			tags: []
		})
	},
	{
		path: `${projectName}/assets/placeholder.svg`,
		type: 'image/svg+xml',
		contents:
			'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"><rect width="1" height="1" fill="#0f172a"/></svg>'
	},
	{
		path: `${projectName}/components/local-image-deck/front.svg`,
		type: 'image/svg+xml',
		contents:
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect id="front_background" width="63" height="88" fill="#fff7ed"/><text id="title" x="8" y="44" font-size="8" fill="#111827">Title</text></svg>'
	},
	{
		path: `${projectName}/components/local-image-deck/back.svg`,
		type: 'image/svg+xml',
		contents:
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><image id="template_background" href="/placeholder.svg" width="63" height="88"/></svg>'
	},
	{
		path: `${projectName}/components/local-image-deck/data.csv`,
		type: 'text/csv',
		contents: 'id,title\n1,Export me\n'
	}
];

async function writeTextFileToOPFS(page: Page, path: string, contents: string, type: string) {
	await page.evaluate(
		async ({ path, contents, type }) => {
			const storage = navigator.storage as StorageManager & {
				getDirectory: () => Promise<FileSystemDirectoryHandle>;
			};
			const root = await storage.getDirectory();
			const parts = path.replace(/^\/+/, '').split('/');
			const fileName = parts.pop()!;
			let dir = root;
			for (const part of parts) {
				dir = await dir.getDirectoryHandle(part, { create: true });
			}
			const handle = await dir.getFileHandle(fileName, { create: true });
			const writable = await handle.createWritable();
			await writable.write(new Blob([contents], { type }));
			await writable.close();
		},
		{ path, contents, type }
	);
}

async function seedTtsLocalProject(page: Page) {
	await Promise.all(
		files.map((file) => writeTextFileToOPFS(page, file.path, file.contents, file.type))
	);
}

async function opfsFileExists(page: Page, path: string) {
	return page.evaluate(async (path) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();
		const parts = path.replace(/^\/+/, '').split('/');
		const fileName = parts.pop();
		if (!fileName) return false;

		let dir = root;
		for (const part of parts) {
			try {
				dir = await dir.getDirectoryHandle(part);
			} catch {
				return false;
			}
		}

		try {
			const handle = await dir.getFileHandle(fileName);
			const file = await handle.getFile();
			return file.size > 0;
		} catch {
			return false;
		}
	}, path);
}

async function listOpfsEntries(page: Page, path: string) {
	return page.evaluate(async (path) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();
		const parts = path.replace(/^\/+/, '').split('/').filter(Boolean);

		let dir = root;
		for (const part of parts) {
			dir = await dir.getDirectoryHandle(part);
		}

		const entries: Array<{ name: string; kind: FileSystemHandleKind }> = [];
		for await (const [name, handle] of dir.entries()) {
			entries.push({ name, kind: handle.kind });
		}

		return entries.sort((a, b) => a.name.localeCompare(b.name));
	}, path);
}

async function ttsExportFolders(page: Page, project: string) {
	const entries = await listOpfsEntries(page, `${project}/tts-export`);
	return entries
		.filter(
			(entry) =>
				entry.kind === 'directory' &&
				/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/.test(entry.name)
		)
		.map((entry) => entry.name);
}

async function latestTtsExportFolder(page: Page, project: string) {
	const folders = await ttsExportFolders(page, project);
	const folder = folders.at(-1);
	expect(folder).toBeTruthy();
	return folder!;
}

async function readOpfsTextFile(page: Page, path: string) {
	return page.evaluate(async (path) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();
		const parts = path.replace(/^\/+/, '').split('/');
		const fileName = parts.pop();
		if (!fileName) throw new Error('Missing file name');

		let dir = root;
		for (const part of parts) {
			dir = await dir.getDirectoryHandle(part);
		}

		const handle = await dir.getFileHandle(fileName);
		const file = await handle.getFile();
		return file.text();
	}, path);
}

async function readOpfsFile(page: Page, path: string) {
	return page.evaluate(async (path) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();
		const parts = path.replace(/^\/+/, '').split('/');
		const fileName = parts.pop();
		if (!fileName) throw new Error('Missing file name');

		let dir = root;
		for (const part of parts) {
			dir = await dir.getDirectoryHandle(part);
		}

		const handle = await dir.getFileHandle(fileName);
		const file = await handle.getFile();
		const bytes = new Uint8Array(await file.arrayBuffer());
		let binary = '';
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}

		return {
			base64: btoa(binary),
			size: file.size,
			type: file.type
		};
	}, path);
}

function contentTypeFor(fileName: string) {
	return fileName.endsWith('.json') ? 'application/json' : 'image/png';
}

async function attachTtsExportFile(
	page: Page,
	testInfo: TestInfo,
	project: string,
	exportFolderName: string,
	fileName: string
) {
	const opfsPath = `${project}/tts-export/${exportFolderName}/${fileName}`;
	const file = await readOpfsFile(page, opfsPath);
	const buffer = Buffer.from(file.base64, 'base64');
	const outputPath = testInfo.outputPath('tts-export', exportFolderName, fileName);

	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	await fs.writeFile(outputPath, buffer);
	await testInfo.attach(fileName, {
		path: outputPath,
		contentType: file.type || contentTypeFor(fileName)
	});

	return {
		fileName,
		size: file.size,
		sha256: createHash('sha256').update(buffer).digest('hex')
	};
}

test('local TTS export renders local images and creates distinct timestamped folders', async ({
	page
}) => {
	test.setTimeout(90_000);

	await page.goto('/app/games');
	await seedTtsLocalProject(page);

	await useBrowserStorage(page);
	await page.goto(`/app/games/${projectName}/export/tts`);

	await expect(page.getByText('TTS export finished successfully!')).toBeVisible({
		timeout: 30_000
	});
	const firstFolders = await ttsExportFolders(page, projectName);
	expect(firstFolders).toHaveLength(1);
	const exportFolderName = firstFolders[0];
	const exportPath = `${projectName}/tts-export/${exportFolderName}`;
	await expect(page.getByText(`Saved to ${exportPath}`)).toBeVisible();
	expect(await opfsFileExists(page, `${exportPath}/local-image-deck_0_70_sheet.png`)).toBe(true);
	expect(await opfsFileExists(page, `${exportPath}/local-image-deck_0_70_back_sheet.png`)).toBe(
		true
	);

	const sheets = await page.evaluate(async (folder) => {
		let dir = await navigator.storage.getDirectory();
		for (const part of folder.split('/')) dir = await dir.getDirectoryHandle(part);
		const results = [];
		for (const side of ['', '_back']) {
			const handle = await dir.getFileHandle(`local-image-deck_0_70${side}_sheet.png`);
			const sheet = await createImageBitmap(await handle.getFile());
			const ctx = new OffscreenCanvas(1, 1).getContext('2d')!;
			ctx.drawImage(sheet, 204, 280, 1, 1, 0, 0, 1, 1);
			results.push({
				width: sheet.width,
				height: sheet.height,
				pixel: [...ctx.getImageData(0, 0, 1, 1).data]
			});
			sheet.close();
		}
		return results;
	}, exportPath);
	// Both PNGs must match the two-row TTS grid, including a one-card deck.
	expect(sheets[0].width).toBe(4096);
	expect(sheets[0].height).toBe(Math.ceil((4096 / 10) * (88 / 63) * 2));
	expect(sheets[1].height).toBe(sheets[0].height);
	expect(sheets[1].pixel).toEqual([15, 23, 42, 255]);

	await page.goto(`/app/games/${projectName}/export/paper`);
	await expect(page.locator('.sheet').getByText('Export me')).toBeVisible();
	await page.goto(`/app/games/${projectName}/export/tts`);
	await expect(page.getByText('TTS export finished successfully!')).toBeVisible({
		timeout: 30_000
	});

	const secondFolders = await ttsExportFolders(page, projectName);
	expect(secondFolders).toHaveLength(2);
	expect(new Set(secondFolders).size).toBe(2);
	expect(await opfsFileExists(page, `${exportPath}/local-image-deck_0_70_sheet.png`)).toBe(true);

	const newestFolder = secondFolders.find((folder) => folder !== exportFolderName);
	expect(newestFolder).toBeTruthy();
	const secondExportPath = `${projectName}/tts-export/${newestFolder}`;
	await expect(page.getByText(`Saved to ${secondExportPath}`)).toBeVisible();
	expect(await opfsFileExists(page, `${secondExportPath}/local-image-deck_0_70_sheet.png`)).toBe(
		true
	);
});

test('a full sheet of copies exports exactly one deck entry and 70 ordered cards', async ({
	page
}) => {
	await page.goto('/app/games');
	await seedTtsLocalProject(page);
	await writeTextFileToOPFS(
		page,
		`${projectName}/components/local-image-deck/data.csv`,
		'id,title,Copies\n1,Export me,70\n',
		'text/csv'
	);
	await useBrowserStorage(page);
	await page.goto(`/app/games/${projectName}/export/tts`);
	await expect(page.getByText('TTS export finished successfully!')).toBeVisible({
		timeout: 15_000
	});
	const folder = await latestTtsExportFolder(page, projectName);
	const save = await readOpfsTextFile(
		page,
		`${projectName}/tts-export/${folder}/${projectName}.json`
	);
	const [deck] = JSON.parse(save).ObjectStates;
	expect(Object.keys(deck.CustomDeck)).toEqual(['1']);
	expect(deck.CustomDeck['1']).toMatchObject({ NumWidth: 10, NumHeight: 7 });
	expect(deck.DeckIDs).toEqual(Array.from({ length: 70 }, (_, index) => 100 + index));
});

test('exports the full western cards TTS package', async ({ page }, testInfo) => {
	test.setTimeout(180_000);

	await page.goto('/app/games');
	await seedProjectFiles(page, westernProjectName);
	// Export validates the project registry, which the shared fixture loader skips.
	const registry = await fs.readFile(
		new URL('../projects/western-cards/feedback/playtests.json', import.meta.url),
		'utf8'
	);
	const registryPath = `${westernProjectName}/feedback/playtests.json`;
	await writeTextFileToOPFS(page, registryPath, registry, 'application/json');
	// Keep multi-deck coverage independent of the sample project's removed decks.
	for (const deck of ['ggd', 'next_deck']) {
		for (const file of files) {
			if (!file.path.startsWith(`${projectName}/components/`)) continue;
			const dest = `${westernProjectName}/components/${deck}/${path.basename(file.path)}`;
			await writeTextFileToOPFS(page, dest, file.contents, file.type);
		}
	}

	await useBrowserStorage(page);
	await page.goto(`/app/games/${westernProjectName}/export/tts`);

	await expect(page.getByText('TTS export finished successfully!')).toBeVisible({
		timeout: 120_000
	});
	expect(await readOpfsTextFile(page, registryPath)).toBe(registry);
	const exportFolderName = await latestTtsExportFolder(page, westernProjectName);
	const exportPath = `${westernProjectName}/tts-export/${exportFolderName}`;
	const jsonExportPath = `tts-export/${exportFolderName}`;
	await expect(page.getByText(`Saved to ${exportPath}`)).toBeVisible();

	const exportFileNames = [
		'ggd_0_70_sheet.png',
		'ggd_0_70_back_sheet.png',
		'western_0_70_sheet.png',
		'western_0_70_back_sheet.png',
		'next_deck_0_70_sheet.png',
		'next_deck_0_70_back_sheet.png',
		'western-cards.json'
	];

	for (const fileName of exportFileNames) {
		expect(await opfsFileExists(page, `${exportPath}/${fileName}`)).toBe(true);
	}

	const manifest = [];
	for (const fileName of exportFileNames) {
		manifest.push(
			await attachTtsExportFile(page, testInfo, westernProjectName, exportFolderName, fileName)
		);
	}
	const manifestPath = testInfo.outputPath('tts-export', 'manifest.json');
	await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
	await testInfo.attach('tts-export-manifest.json', {
		path: manifestPath,
		contentType: 'application/json'
	});

	const exportJson = JSON.parse(await readOpfsTextFile(page, `${exportPath}/western-cards.json`));
	expect(
		exportJson.ObjectStates.map((state: { Nickname: string }) => state.Nickname).sort()
	).toEqual(['ggd', 'next_deck', 'western']);
	const westernDeck = exportJson.ObjectStates.find(
		(state: { Nickname: string }) => state.Nickname === 'western'
	);
	if (!westernDeck) {
		throw new Error('western deck missing from TTS export');
	}
	const customDeck = Object.values(westernDeck.CustomDeck)[0] as {
		FaceURL: string;
		BackURL: string;
	};
	expect(customDeck.FaceURL).toBe(`${jsonExportPath}/western_0_70_sheet.png`);
	expect(customDeck.BackURL).toBe(`${jsonExportPath}/western_0_70_back_sheet.png`);
});
