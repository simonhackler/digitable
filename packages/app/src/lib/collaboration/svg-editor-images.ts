export const ORIGINAL_HREF_ATTR = 'data-digitable-original-href';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

export function setSvgImageHref(image: SVGImageElement, value: string) {
	const root = image.ownerSVGElement ?? image.ownerDocument.documentElement;
	if (!root.hasAttribute('xmlns:xlink')) root.setAttribute('xmlns:xlink', XLINK_NS);
	image.setAttribute('href', value);
	image.setAttributeNS(XLINK_NS, 'xlink:href', value);
}

/** Resolve display URLs while retaining portable references for document commits. */
export async function resolveSvgEditorImages(
	source: string,
	resolve: (href: string) => Promise<string>
) {
	if (!source) return { value: source, objectUrls: [] };
	const document = new DOMParser().parseFromString(source, 'image/svg+xml');
	const root = document.documentElement;
	if (root.localName !== 'svg') return { value: source, objectUrls: [] };
	const objectUrls: string[] = [];
	await Promise.all(
		Array.from(root.querySelectorAll<SVGImageElement>('image')).map(async (image) => {
			const href = (image.getAttribute('href') ?? image.getAttribute('xlink:href') ?? '').trim();
			if (!href || /^(data|blob|https?|file):/i.test(href)) return;
			const resolved = await resolve(href);
			image.setAttribute(ORIGINAL_HREF_ATTR, href);
			setSvgImageHref(image, resolved);
			if (resolved.startsWith('blob:')) objectUrls.push(resolved);
		})
	);
	return { value: new XMLSerializer().serializeToString(root), objectUrls };
}

export function restoreSvgEditorImages(root: Element) {
	for (const image of root.querySelectorAll<SVGImageElement>('image')) {
		const href = image.getAttribute(ORIGINAL_HREF_ATTR);
		if (!href) continue;
		setSvgImageHref(image, href);
		image.removeAttribute(ORIGINAL_HREF_ATTR);
	}
}
