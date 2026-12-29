import { createCardRenderer, createFaceLoader } from '$lib/card-renderer';
import { encodeText, hashBytes, type ProjectSnapshot } from '$lib/collaboration';
import { loadRequiredTableSnapshot } from '$lib/play/table-surface';
import { tableReferencedDeckNames } from '@svg-table/table/setup';
import {
	getProjectFilePath,
	loadSpreadsheetDataFromDocument
} from '../../routes/games/[gameName]/data-loader';
import { getSvgDataMap, loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';
import { backgroundSvg } from './render-rules';
import { rulesInputs, template, type ArtworkEntry, type ArtworkSlot } from './rules-publication';

export type Artwork = {
	entries: (ArtworkSlot & ({ part: string } | { digest: string }))[];
	parts: Map<string, Blob>;
	keys: (ArtworkSlot & { key: string })[];
};

// Keep only hashes in the reuse index. The server independently checks that
// the publisher can reuse the normalized image for this project.
export async function renderPublication(
	project: string,
	snapshot: ProjectSnapshot,
	reuse: Map<string, string>,
	signal: AbortSignal
): Promise<Artwork> {
	const parser = new DOMParser();
	const { entries } = rulesInputs(snapshot, (source) => {
		const root = parser.parseFromString(source, 'image/svg+xml').documentElement;
		if (!(root instanceof SVGSVGElement)) throw new Error('Invalid SVG template.');
		return root;
	});
	const loaded = loadRequiredTableSnapshot(snapshot);
	if (loaded.error) throw new Error(loaded.error.message);
	const background = backgroundSvg(loaded.data);
	if (!background) throw new Error('Missing setup/table.svg.');
	await document.fonts.ready;
	const fonts = Array.from(document.fonts, (font) => [
		font.family,
		font.style,
		font.weight,
		font.status
	]);
	const renderer = createCardRenderer(project, snapshot);
	const artwork: Artwork = { entries: [], parts: new Map(), keys: [] };
	const assets = new Map<string, string>();
	const rendered = new Map<string, string>();
	const distinct = new Set<string>();
	let pixels = 0;
	let bytes = 0;

	async function render(svg: SVGSVGElement, { width, height, side }: ArtworkEntry) {
		signal.throwIfAborted();
		// generateSvg gives previews a random DOM id. It isn't a render input.
		if (side !== 'background') svg.removeAttribute('id');
		if (!svg.hasAttribute('viewBox'))
			svg.setAttribute(
				'viewBox',
				`0 0 ${parseFloat(svg.getAttribute('width')!)} ${parseFloat(svg.getAttribute('height')!)}`
			);
		svg.setAttribute('width', String(width));
		svg.setAttribute('height', String(height));
		const dependencies = [];
		for (const image of svg.querySelectorAll('image')) {
			const ref = image.href.baseVal.trim();
			if (!ref || /^data:image\//i.test(ref)) continue;
			const path = getProjectFilePath(project, ref)?.slice(project.length + 2);
			if (!path?.startsWith('assets/')) throw new Error('Use an image from the project assets.');
			if (!assets.has(path)) {
				const file = snapshot.member('asset', path as `assets/${string}`);
				if (!file) throw new Error(`Missing ${path}.`);
				assets.set(path, await hashBytes(file.document.content));
			}
			dependencies.push(assets.get(path));
		}
		const key = await hashBytes(
			encodeText(
				JSON.stringify([
					'webp-v1',
					navigator.userAgent,
					fonts,
					side === 'background',
					width,
					height,
					new XMLSerializer().serializeToString(svg),
					dependencies
				])
			)
		);
		const digest = reuse.get(key);
		const identity = digest ?? key;
		if (!distinct.has(identity)) {
			distinct.add(identity);
			if (distinct.size > 256) throw new Error('Artwork exceeds 256 distinct images.');
			pixels += width * height;
			if (pixels > 32_000_000) throw new Error('Artwork exceeds 32 megapixels.');
		}
		if (digest) return { key, digest };
		const cached = rendered.get(key);
		if (cached) return { key, part: cached };
		const canvas = await renderer.render(svg, side !== 'background');
		if (canvas.width !== width || canvas.height !== height)
			throw new Error('Unexpected artwork size.');
		const blob = await new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(
				(blob) => {
					if (blob?.type === 'image/webp' && blob.size) resolve(blob);
					else reject(new Error('WebP export failed.'));
				},
				'image/webp',
				side === 'background' ? 0.9 : 0.8
			)
		);
		bytes += blob.size;
		if (blob.size > 4 * 1024 ** 2 || bytes > 8 * 1024 ** 2)
			throw new Error('Artwork exceeds the upload limit.');
		const part = `image${artwork.parts.size}`;
		rendered.set(key, part);
		artwork.parts.set(part, blob);
		return { key, part };
	}

	async function bind(slot: ArtworkSlot, face: Promise<Awaited<ReturnType<typeof render>>>) {
		const { key, ...image } = await face.catch((cause) => {
			throw new Error(
				`${slot.cardId ?? 'Table'} ${slot.side}: ${cause instanceof Error ? cause.message : 'Could not render artwork.'}`
			);
		});
		artwork.keys.push({ ...slot, key });
		artwork.entries.push({ ...slot, ...image });
	}

	try {
		await bind({ side: 'background' }, render(background, entries[0]));
		for (const deck of tableReferencedDeckNames(loaded.data.table)) {
			const front = loadSvgTemplate(template(snapshot, deck, 'front'));
			const back = loadSvgTemplate(template(snapshot, deck, 'back'));
			const sheet = loadSpreadsheetDataFromDocument(
				getSvgDataMap(front, back),
				deck,
				snapshot.member('component-data', `components/${deck}/data.csv`)?.document
			);
			if (sheet.error) throw new Error(sheet.error.message);
			const headers = sheet.data.cols.map((column) => column.title as string);
			const sizes = entries.slice(artwork.entries.length, artwork.entries.length + 2);
			const faces = {
				front: createFaceLoader(front, headers, '', (svg) => render(svg, sizes[0])),
				back: createFaceLoader(back, headers, 'back_', (svg) => render(svg, sizes[1]))
			};
			for (const row of sheet.data.data) {
				for (const side of ['front', 'back'] as const) {
					const cardId = row[0];
					const expected = entries[artwork.entries.length];
					if (expected?.cardId !== cardId || expected.side !== side)
						throw new Error(`Check card IDs in ${deck}.`);
					await bind({ cardId, side }, faces[side](row));
				}
			}
		}
		return artwork;
	} finally {
		renderer.destroy();
	}
}
