import { Texture } from 'pixi.js';
import {
	isEmbeddedImageReference,
	loadSpreadsheetData,
	loadSpreadsheetDataFromDocument,
	resolveImageReference,
	resolveSnapshotImageReference
} from '../../routes/games/[gameName]/data-loader';
import {
	generateSvg,
	getSvgDataMap,
	loadSvgTemplate
} from '../../routes/games/[gameName]/svg-helpers';
import { joinFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import type { ParsedSvg } from './initComponent';
import { COMPONENTS_DIR } from '$lib/workspace/project-layout';
import { decodeText, serializeProjectMember, type ProjectSnapshot } from '$lib/collaboration';

async function decode(url: string, owned: boolean) {
	const image = new Image();
	image.src = url;
	try {
		await image.decode();
		return image;
	} finally {
		if (owned) URL.revokeObjectURL(url);
	}
}

// Draw ordinary background images directly. Let the browser render the complete
// SVG when image order, CSS, clipping or compositing requires SVG semantics.
function canComposite(svg: SVGSVGElement) {
	if (
		svg.hasAttribute('preserveAspectRatio') ||
		svg.hasAttribute('transform') ||
		svg.querySelector('style, use, defs image, svg')
	)
		return false;
	let painted = false;
	for (const node of svg.querySelectorAll('*')) {
		if (node.closest('defs, title, desc, metadata')) continue;
		if (node.localName === 'g') continue;
		if (node.localName !== 'image') {
			painted = true;
			continue;
		}
		if (painted || !node.hasAttribute('width') || !node.hasAttribute('height')) return false;
		// Network references must remain subject to the browser's SVG image
		// restrictions rather than becoming new cross-origin canvas requests.
		if (/^(https?|file):/i.test((node as SVGImageElement).href.baseVal.trim())) return false;
		if (
			node.closest(
				'[clip-path], [mask], [filter], [opacity], [display], [visibility], g[style], image[style]'
			)
		)
			return false;
		if (
			['x', 'y', 'width', 'height'].some((key) => !Number.isFinite(Number(node.getAttribute(key))))
		)
			return false;
	}
	return true;
}

async function renderFace(
	svg: SVGSVGElement,
	image: (path: string) => Promise<HTMLImageElement>,
	embed: (path: string) => Promise<string>
) {
	const layers = Array.from(svg.querySelectorAll('image'));
	const composite = layers.length > 0 && canComposite(svg);
	const backgrounds = await Promise.all(
		layers.map(async (layer) => {
			const path = layer.href.baseVal;
			if (!path) {
				layer.remove();
				return;
			}
			if (!composite) {
				layer.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
				layer.setAttribute('href', await embed(path));
				return;
			}
			const matrix = new DOMMatrix();
			for (
				let node: SVGGraphicsElement | null = layer;
				node && node !== svg;
				node = node.parentElement as SVGGraphicsElement | null
			) {
				const transform = node.transform.baseVal.consolidate();
				if (transform) matrix.preMultiplySelf(transform.matrix);
			}
			layer.remove();
			return { layer, matrix, bitmap: await image(path) };
		})
	);
	const url = URL.createObjectURL(
		new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' })
	);
	const overlay = await decode(url, true);
	const canvas = document.createElement('canvas');
	canvas.width = overlay.naturalWidth;
	canvas.height = overlay.naturalHeight;
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'white';
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.imageSmoothingQuality = 'high';
	const box = svg.viewBox.baseVal;
	for (const background of backgrounds) {
		if (!background) continue;
		const { layer, matrix, bitmap } = background;
		ctx.save();
		if (box.width && box.height) {
			const scale = Math.min(canvas.width / box.width, canvas.height / box.height);
			ctx.translate(
				(canvas.width - box.width * scale) / 2,
				(canvas.height - box.height * scale) / 2
			);
			ctx.scale(scale, scale);
			ctx.translate(-box.x, -box.y);
		}
		ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
		const width = layer.width.baseVal.value;
		const height = layer.height.baseVal.value;
		ctx.translate(layer.x.baseVal.value, layer.y.baseVal.value);
		const ratio = layer.preserveAspectRatio.baseVal;
		if (ratio.align === SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_NONE) {
			ctx.drawImage(bitmap, 0, 0, width, height);
		} else {
			// SVG's nine alignment constants are ordered xMin/xMid/xMax for
			// each of yMin, yMid and yMax. The default is xMidYMid meet.
			const index = ratio.align - SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_XMINYMIN;
			const slice = ratio.meetOrSlice === SVGPreserveAspectRatio.SVG_MEETORSLICE_SLICE;
			const scale = (slice ? Math.max : Math.min)(
				width / bitmap.naturalWidth,
				height / bitmap.naturalHeight
			);
			const w = bitmap.naturalWidth * scale;
			const h = bitmap.naturalHeight * scale;
			ctx.beginPath();
			ctx.rect(0, 0, width, height);
			ctx.clip();
			ctx.drawImage(
				bitmap,
				((width - w) * (index % 3)) / 2,
				((height - h) * Math.floor(index / 3)) / 2,
				w,
				h
			);
		}
		ctx.restore();
	}
	ctx.drawImage(overlay, 0, 0);
	return Texture.from(canvas, true);
}

/** A play surface owns one immutable source, its decoded images and its face textures. */
export function createCardLoader(projectName: string, source: FsDir | ProjectSnapshot) {
	const images = new Map<string, Promise<HTMLImageElement>>();
	const embedded = new Map<string, Promise<string>>();
	const textures = new Set<Promise<Texture>>();
	function resolve(path: string, inline: boolean) {
		return 'rootUrl' in source
			? resolveSnapshotImageReference(source, projectName, path, inline)
			: resolveImageReference(source, projectName, path, inline);
	}
	function image(path: string) {
		const cached = images.get(path);
		if (cached) return cached;
		const pending = resolve(path, false).then((url) =>
			decode(url, !isEmbeddedImageReference(path))
		);
		images.set(path, pending);
		return pending;
	}
	function embed(path: string) {
		const cached = embedded.get(path);
		if (cached) return cached;
		const pending = resolve(path, true);
		embedded.set(path, pending);
		return pending;
	}
	async function load(cardName: string): Promise<ParsedSvg[]> {
		async function template(side: 'front' | 'back') {
			const path = `${COMPONENTS_DIR}/${cardName}/${side}.svg` as const;
			if ('rootUrl' in source) {
				const member = source.member('component-svg', path);
				if (!member) throw new Error(`Missing SVG template ${path}.`);
				return loadSvgTemplate(
					decodeText(serializeProjectMember('component-svg', member.document))
				);
			}
			const file = await source.readText(joinFsPath(projectName, path));
			if (file.error) throw new Error(file.error.message);
			return loadSvgTemplate(file.data);
		}
		const [front, back] = await Promise.all([template('front'), template('back')]);
		const columns = getSvgDataMap(front, back);
		const sheet =
			'rootUrl' in source
				? loadSpreadsheetDataFromDocument(
						columns,
						cardName,
						source.member('component-data', `components/${cardName}/data.csv`)?.document
					)
				: await loadSpreadsheetData(columns, projectName, cardName, source);
		if (sheet.error) throw new Error(sheet.error.message);
		const headers = sheet.data.cols.map((column) => column.title as string);
		const id = headers.indexOf('id');
		const box = front.viewBox.baseVal;
		const width = box.width || parseFloat(front.getAttribute('width') ?? '') || 1;
		const height = box.height || parseFloat(front.getAttribute('height') ?? '') || 1;

		function side(svg: SVGSVGElement, prefix = '') {
			const cache = new Map<string, Promise<Texture>>();
			const indexes = headers.flatMap((name, i) =>
				name.startsWith(prefix) && svg.getElementById(name.slice(prefix.length)) ? [i] : []
			);
			return (row: string[]) => async () => {
				const key = JSON.stringify(indexes.map((index) => row[index]));
				const cached = cache.get(key);
				if (cached) return cached;
				const face = generateSvg(svg, headers, row, undefined, { columnPrefix: prefix });
				const pending = renderFace(face, image, embed);
				cache.set(key, pending);
				textures.add(pending);
				return pending;
			};
		}
		const frontFace = side(front);
		const backFace = side(back, 'back_');
		return sheet.data.data.map((row) => ({
			id: row[id],
			width,
			height,
			front: frontFace(row),
			back: backFace(row)
		}));
	}
	return {
		load,
		destroy() {
			for (const texture of textures)
				void texture.then(
					(value) => value.destroy(true),
					() => {}
				);
			textures.clear();
			images.clear();
			embedded.clear();
		}
	};
}
