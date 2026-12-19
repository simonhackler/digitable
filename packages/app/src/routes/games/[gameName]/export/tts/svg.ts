const SVG_NS = 'http://www.w3.org/2000/svg';

function positive(value: string | null) {
	const n = Number.parseFloat(value ?? '');
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function aspectRatio(svg: SVGSVGElement) {
	const box = svg.viewBox.baseVal;
	if (box.width > 0 && box.height > 0) return box.height / box.width;
	const width = positive(svg.getAttribute('width'));
	const height = positive(svg.getAttribute('height'));
	return width && height ? height / width : 1;
}

// SVGs containing HTML can taint the canvas and prevent PNG encoding.
export function prepareFace(svg: SVGSVGElement, width: number, height: number) {
	svg.setAttribute('width', String(Math.ceil(width)));
	svg.setAttribute('height', String(Math.ceil(height)));
	svg.removeAttribute('style');
	svg.removeAttribute('preserveAspectRatio'); // SVG default: xMidYMid meet
	for (const object of svg.querySelectorAll('foreignObject')) {
		const div = object.querySelector('div');
		const style = (div ?? object).style;
		const text = document.createElementNS(SVG_NS, 'text');
		const x = object.getAttribute('x') ?? '0';
		const size = style.fontSize || '12px';
		const dy = positive(style.lineHeight) ?? (positive(size) ?? 12) * 1.2;
		text.setAttribute('x', x);
		text.setAttribute('y', object.getAttribute('y') ?? '0');
		text.setAttribute('font-size', size);
		text.setAttribute('font-family', style.fontFamily || 'sans-serif');
		text.setAttribute('dominant-baseline', 'hanging');
		if (object.id) text.id = object.id;
		const transform = object.getAttribute('transform');
		if (transform) text.setAttribute('transform', transform);
		if (style.color) text.setAttribute('fill', style.color);
		if (style.fontWeight) text.setAttribute('font-weight', style.fontWeight);
		(div?.textContent ?? '').split('\n').forEach((line, i) => {
			const span = document.createElementNS(SVG_NS, 'tspan');
			span.setAttribute('x', x);
			if (i) span.setAttribute('dy', String(dy));
			span.textContent = line;
			text.appendChild(span);
		});
		object.replaceWith(text);
	}
}
