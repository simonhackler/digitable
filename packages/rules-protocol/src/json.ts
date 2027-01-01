export const frameBytes = 2 * 1024 * 1024;
const maxDepth = 64;
export const maxTokens = 100_000;
const encoder = new TextEncoder();

export function check(condition: unknown): asserts condition {
	if (!condition) throw new Error('Invalid rules data');
}

export function bytes(value: string) {
	return encoder.encode(value).byteLength;
}

export function safeKey(key: string) {
	return (
		key.length <= 1024 &&
		bytes(key) <= 1024 &&
		!/\p{Cc}/u.test(key) &&
		key !== 'prototype' &&
		!Object.hasOwn(Object.prototype, key)
	);
}

function validNumber(value: number) {
	return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

// Count values (including containers) and object keys as tokens. Decode only
// individual string literals with JSON.parse: a whole-object parse loses duplicates.
export function parseJson(data: Uint8Array, maxBytes = frameBytes): unknown {
	check(Number.isSafeInteger(maxBytes) && data.byteLength <= maxBytes);
	const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
	const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
	let offset = 0;
	let tokens = 0;

	function peek() {
		while (offset < source.length && ' \n\r\t'.includes(source[offset])) offset++;
		return source[offset];
	}

	function string(): string {
		check(source[offset] === '"');
		const start = ++offset;
		let escaped = false;
		while (offset < source.length && source[offset] !== '"') {
			check(source.charCodeAt(offset) >= 32);
			if (source[offset] === '\\') {
				escaped = true;
				offset++;
			}
			offset++;
		}
		check(source[offset] === '"');
		const end = offset++;
		if (!escaped) return source.slice(start, end);
		let result: string;
		try {
			result = JSON.parse(source.slice(start - 1, offset));
		} catch {
			throw new Error('Invalid JSON string');
		}
		check(!/[\uD800-\uDFFF]/u.test(result));
		return result;
	}

	function read(depth: number): unknown {
		check(++tokens <= maxTokens);
		const first = peek();
		if (first === '{' || first === '[') {
			check(depth < maxDepth);
			offset++;
			const object: Record<string, unknown> = {};
			const array: unknown[] = [];
			const end = first === '{' ? '}' : ']';
			if (peek() !== end) {
				for (;;) {
					if (first === '{') {
						check(++tokens <= maxTokens && peek() === '"');
						const key = string();
						check(safeKey(key) && !Object.hasOwn(object, key) && peek() === ':');
						offset++;
						object[key] = read(depth + 1);
					} else {
						array.push(read(depth + 1));
					}
					if (peek() === end) break;
					check(source[offset++] === ',');
				}
			}
			offset++;
			return first === '{' ? object : array;
		}
		if (first === '"') return string();
		for (const literal of ['null', 'true', 'false']) {
			if (source.startsWith(literal, offset)) {
				offset += literal.length;
				return literal === 'null' ? null : literal === 'true';
			}
		}
		number.lastIndex = offset;
		const match = number.exec(source);
		check(match && match[0].length <= 64);
		offset = number.lastIndex;
		const value = Number(match[0]);
		check(validNumber(value));
		// Rounding (including underflow) must not manufacture a valid integer
		// revision, player count or byte length from a fractional token.
		if (Number.isInteger(value) && /[.eE]/.test(match[0])) {
			const [mantissa, exponent = '0'] = match[0].split(/[eE]/);
			const fraction = mantissa.split('.')[1] ?? '';
			const places = fraction.length - Number(exponent);
			if (places > 0) check(!/[1-9]/.test(mantissa.replace('.', '').slice(-places)));
		}
		return value;
	}

	const result = read(0);
	peek();
	check(offset === source.length);
	return result;
}

// Direct local runtime results and outbound frames need the same bounds as
// parsed bytes. Check before stringify, including repeated/cyclic references.
export function measureJson(value: unknown, limit = frameBytes) {
	let tokens = 0;
	let chars = 0;
	function visit(item: unknown, depth: number) {
		check(++tokens <= maxTokens);
		if (item === null || typeof item === 'boolean') return;
		if (typeof item === 'number') return check(validNumber(item));
		if (typeof item === 'string') {
			chars += item.length;
			return check(chars <= limit && !/[\uD800-\uDFFF]/u.test(item));
		}
		check(typeof item === 'object' && depth < maxDepth);
		if (Array.isArray(item)) {
			check(item.length <= maxTokens - tokens && Object.keys(item).length === item.length);
			for (const child of item) visit(child, depth + 1);
			return;
		}
		const proto = Object.getPrototypeOf(item);
		check(proto === Object.prototype || proto === null);
		const keys = Object.keys(item);
		tokens += keys.length;
		check(tokens <= maxTokens);
		for (const key of keys) {
			chars += key.length;
			check(chars <= limit && safeKey(key) && !/[\uD800-\uDFFF]/u.test(key));
			visit(Reflect.get(item, key), depth + 1);
		}
	}
	visit(value, 0);
	const text = JSON.stringify(value);
	const size = bytes(text);
	check(size <= limit);
	return { text, size, tokens };
}

export function sameJson(left: unknown, right: unknown): boolean {
	let remaining = maxTokens;
	let chars = frameBytes;
	function equal(a: unknown, b: unknown, depth: number): boolean {
		if (--remaining < 0) return false;
		if (a === null || typeof a !== 'object') {
			if (typeof a === 'string') chars -= a.length;
			return (
				chars >= 0 &&
				a === b &&
				(a === null ||
					typeof a === 'string' ||
					typeof a === 'boolean' ||
					(typeof a === 'number' && validNumber(a)))
			);
		}
		if (b === null || typeof b !== 'object' || depth >= maxDepth) return false;
		if (Array.isArray(a) || Array.isArray(b)) {
			return (
				Array.isArray(a) &&
				Array.isArray(b) &&
				a.length === b.length &&
				a.length <= remaining &&
				Object.keys(a).length === a.length &&
				Object.keys(b).length === b.length &&
				a.every((entry, i) => equal(entry, b[i], depth + 1))
			);
		}
		for (const value of [a, b]) {
			const proto = Object.getPrototypeOf(value);
			if (proto !== null && proto !== Object.prototype) return false;
		}
		const keys = Object.keys(a);
		remaining -= keys.length;
		if (remaining < 0 || keys.length !== Object.keys(b).length) return false;
		for (const key of keys) {
			chars -= key.length;
			if (
				chars < 0 ||
				!Object.hasOwn(b, key) ||
				!equal(Reflect.get(a, key), Reflect.get(b, key), depth + 1)
			)
				return false;
		}
		return true;
	}
	return equal(left, right, 0);
}
