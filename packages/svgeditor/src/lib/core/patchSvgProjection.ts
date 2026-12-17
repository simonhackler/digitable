import { SVG_INCREMENTAL_ATTRIBUTES, SVG_NODE_ID_ATTRIBUTE } from '../crdt/codec';

/** Patch ordinary remote attribute edits in place; structural/text/resource changes use a full load. */
export function patchSvgProjection(root: Element, before: Document, after: Document): boolean {
	if (after.getElementsByTagName('parsererror').length) return false;
	const previous = [
		before.documentElement,
		...Array.from(before.documentElement.querySelectorAll('*'))
	];
	const incoming = [
		after.documentElement,
		...Array.from(after.documentElement.querySelectorAll('*'))
	];
	if (previous.length !== incoming.length) return false;
	const elements = new Map(
		[root, ...Array.from(root.querySelectorAll(`[${SVG_NODE_ID_ATTRIBUTE}]`))].map(
			(element) => [element.getAttribute(SVG_NODE_ID_ATTRIBUTE), element] as const
		)
	);
	const changes: { element: Element; name: string; value: string | null }[] = [];
	for (let index = 0; index < incoming.length; index += 1) {
		const next = incoming[index];
		const old = previous[index];
		const id = next.getAttribute(SVG_NODE_ID_ATTRIBUTE);
		const element = id ? elements.get(id) : undefined;
		if (
			!element ||
			id !== old.getAttribute(SVG_NODE_ID_ATTRIBUTE) ||
			next.tagName !== old.tagName ||
			next.parentElement?.getAttribute(SVG_NODE_ID_ATTRIBUTE) !==
				old.parentElement?.getAttribute(SVG_NODE_ID_ATTRIBUTE)
		)
			return false;
		const texts = [old, next].map((node) =>
			Array.from(node.childNodes)
				.filter((child) => child.nodeType === 3 || child.nodeType === 4)
				.map((child) => child.nodeValue ?? '')
				.join('')
		);
		if (texts[0] !== texts[1]) return false;
		const names = new Set([
			...Array.from(old.attributes, (attribute) => attribute.name),
			...Array.from(next.attributes, (attribute) => attribute.name),
			...Array.from(element.attributes, (attribute) => attribute.name).filter((name) =>
				SVG_INCREMENTAL_ATTRIBUTES.has(name)
			)
		]);
		for (const name of names) {
			const value = next.getAttribute(name);
			if (index === 0 || !SVG_INCREMENTAL_ATTRIBUTES.has(name)) {
				if (value !== old.getAttribute(name)) return false;
				continue;
			}
			// Local edits can differ from both remote projections, including a peer restoring an old value.
			if (value === element.getAttribute(name)) continue;
			changes.push({ element, name, value });
		}
	}
	// Validate the complete change set before modifying any live elements.
	for (const { element, name, value } of changes) {
		if (value === null) element.removeAttribute(name);
		else element.setAttribute(name, value);
	}
	return true;
}
