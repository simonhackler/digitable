import {
	isEmbeddedImageReference,
	resolveImageReference,
	resolveSnapshotImageReference
} from '../routes/games/[gameName]/data-loader';
import { generateSvg } from '../routes/games/[gameName]/svg-helpers';
import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import type { ProjectSnapshot } from '$lib/collaboration';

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
	embed: (path: string) => Promise<string>,
	opaque: boolean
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
	if (opaque) {
		ctx.fillStyle = 'white';
		ctx.fillRect(0, 0, canvas.width, canvas.height);
	}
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
	return canvas;
}

/** Share decoded artwork only within a single project snapshot or play session. */
export function createCardRenderer(projectName: string, source: FsDir | ProjectSnapshot) {
	const images = new Map<string, Promise<HTMLImageElement>>();
	const embedded = new Map<string, Promise<string>>();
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
	return {
		render(svg: SVGSVGElement, opaque = false) {
			return renderFace(svg, image, embed, opaque);
		},
		destroy() {
			images.clear();
			embedded.clear();
		}
	};
}

/** Copies and shared backs only need one render per distinct set of visible fields. */
export function createFaceLoader<T>(
	template: SVGSVGElement,
	headers: string[],
	columnPrefix: string,
	render: (svg: SVGSVGElement) => Promise<T>
) {
	const cache = new Map<string, Promise<T>>();
	const indexes = headers.flatMap((name, i) =>
		name.startsWith(columnPrefix) && template.getElementById(name.slice(columnPrefix.length))
			? [i]
			: []
	);
	return (row: string[]) => {
		const key = JSON.stringify(indexes.map((index) => row[index]));
		const cached = cache.get(key);
		if (cached) return cached;
		const pending = render(generateSvg(template, headers, row, undefined, { columnPrefix }));
		cache.set(key, pending);
		return pending;
	};
}
