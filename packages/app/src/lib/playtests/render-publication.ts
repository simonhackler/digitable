import { createCardRenderer } from '$lib/card-renderer';
import { encodeText, hashBytes, type ProjectSnapshot } from '$lib/collaboration';
import { deckCards, prepareDeck } from '$lib/play/browser-deck';
import { getProjectFilePath } from '../../routes/games/[gameName]/data-loader';
import { loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';
import { backgroundSvg, sizeFace } from './render-rules';
import { rulesInputs } from './rules-publication';
import { artworkLimits, type ArtworkSlot, type ArtworkReference } from './publication-contract';

export type Artwork = {
	entries: ArtworkReference[];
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
	const { root, authored, templates } = rulesInputs(snapshot, (source) => {
		const svg = loadSvgTemplate(source);
		if (!(svg instanceof SVGSVGElement)) throw new Error('Invalid SVG template.');
		return svg;
	});
	const background = backgroundSvg(root, authored);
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

	async function render(svg: SVGSVGElement) {
		signal.throwIfAborted();
		const card = svg !== background;
		if (card) {
			// generateSvg gives previews a random DOM id. It isn't a render input.
			sizeFace(svg).removeAttribute('id');
		}
		const width = svg.width.baseVal.value;
		const height = svg.height.baseVal.value;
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
					!card,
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
			if (distinct.size > artworkLimits.images)
				throw new Error('Artwork exceeds 256 distinct images.');
			pixels += width * height;
			if (pixels > artworkLimits.pixels) throw new Error('Artwork exceeds 32 megapixels.');
		}
		if (digest) return { key, digest };
		const cached = rendered.get(key);
		if (cached) return { key, part: cached };
		const canvas = await renderer.render(svg, card);
		if (canvas.width !== width || canvas.height !== height)
			throw new Error('Unexpected artwork size.');
		const blob = await new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(
				(blob) => {
					if (blob?.type === 'image/webp' && blob.size) resolve(blob);
					else reject(new Error('WebP export failed.'));
				},
				'image/webp',
				card ? 0.8 : 0.9
			)
		);
		bytes += blob.size;
		if (blob.size > artworkLimits.imageBytes || bytes > artworkLimits.totalBytes)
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
		await bind({ side: 'background' }, render(background));
		for (const deck of templates) {
			for (const { id, front, back } of deckCards(prepareDeck(deck), render)) {
				if (!deck.fields.has(id)) throw new Error(`Check card IDs in ${deck.name}.`);
				await bind({ cardId: id, side: 'front' }, front());
				await bind({ cardId: id, side: 'back' }, back());
			}
		}
		return artwork;
	} finally {
		renderer.destroy();
	}
}
