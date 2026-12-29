import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';

type FixtureFile = { dest: string; base64: string };

const projects = fileURLToPath(new URL('../../projects/', import.meta.url));
const excluded = new Set([
	'.automerge',
	'feedback',
	'tts-export',
	'system',
	'files',
	'node_modules'
]);
const fixtures = new Map<string, Promise<FixtureFile[]>>();

async function readDirectory(
	directory: string,
	destination: string,
	includeFileAssets: boolean
): Promise<FixtureFile[]> {
	const entries = await readdir(directory, { withFileTypes: true });
	const files = await Promise.all(
		entries
			.filter(
				(entry) => !excluded.has(entry.name) && (includeFileAssets || entry.name !== 'assets')
			)
			.map(async (entry) => {
				const source = join(directory, entry.name);
				const dest = `${destination}/${entry.name}`;
				if (entry.isDirectory()) return readDirectory(source, dest, includeFileAssets);
				return { dest, base64: await readFile(source, 'base64') };
			})
	);
	return files.flat();
}

// Source fixtures are immutable during a run; browser writes always go to fresh OPFS storage.
export function projectFiles(project: string, includeFileAssets: boolean) {
	const key = `${project}:${includeFileAssets}`;
	const cached = fixtures.get(key);
	if (cached) return cached;
	const files = readDirectory(join(projects, project), `/${project}`, includeFileAssets);
	fixtures.set(key, files);
	return files;
}

// Keep the real art and paths for interaction tests, without importing ~27 MB of
// print-resolution PNGs into each new project. Cache only immutable fixture bytes.
export async function playProjectFiles(page: Page, project: string) {
	const key = `${project}:play`;
	const cached = fixtures.get(key);
	if (cached) return cached;
	const files = page.evaluate(
		async (files) => {
			// The OPFS seed page is an SVG document.
			const canvas = document.implementation.createHTMLDocument().createElement('canvas');
			for (const file of files) {
				if (!file.dest.includes('/assets/') || !file.dest.endsWith('.png')) continue;
				const image = new Image();
				image.src = `data:image/png;base64,${file.base64}`;
				await image.decode();
				if (image.naturalWidth <= 192) continue;
				canvas.width = 192;
				canvas.height = Math.round((image.naturalHeight * canvas.width) / image.naturalWidth);
				canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
				file.base64 = canvas.toDataURL().split(',')[1];
			}
			return files;
		},
		await projectFiles(project, true)
	);
	fixtures.set(key, files);
	return files;
}
