import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseJson, sameJson } from '../src';

describe('strict JSON frames', () => {
	test('decodes UTF-8, escapes and numbers from exactly the supplied byte range', () => {
		const frame = Buffer.from(
			'!\t{"♥":["\\ud83d\\ude00","\\\\\\"",null,true,false,-1.5e-2,12.34e2]}\r\n!'
		);
		assert.deepEqual(parseJson(frame.subarray(1, -1)), {
			'♥': ['😀', '\\"', null, true, false, -0.015, 1234]
		});
	});

	test('rejects invalid UTF-8 rather than inserting a replacement character', () => {
		assert.throws(() => parseJson(Uint8Array.of(34, 0xc0, 0x80, 34)));
		assert.throws(() => parseJson(Uint8Array.of(34, 0xe2, 0x82, 34)));
	});

	for (const source of [
		'',
		'\uFEFFnull',
		'true false',
		'[1,]',
		'{"a":1',
		'{"a":1,}',
		'"line\nbreak"',
		'"\\x41"',
		'"\\ud800"',
		'"\\udfff"',
		'{"a":1,"a":2}',
		'[{"x":0,"\\u0078":1}]',
		'{"__proto__":{}}',
		'{"constructor":0}',
		'{"prototype":0}',
		'{"a\\u0000":1}',
		'NaN',
		'Infinity',
		'01',
		'-.2',
		'1.',
		'1e',
		'1e400',
		'1e-400',
		'9007199254740992',
		'1.0000000000000000001',
		'0.' + '1'.repeat(63)
	]) {
		test(`rejects ${JSON.stringify(source)}`, () => {
			assert.throws(() => parseJson(Buffer.from(source)));
		});
	}

	test('enforces byte limits, including multibyte keys', () => {
		const emoji = Buffer.from('"😀"');
		assert.equal(parseJson(emoji, 6), '😀');
		assert.throws(() => parseJson(emoji, 5));
		const frame = Buffer.alloc(2 * 1024 * 1024 + 1, ' ');
		frame[0] = 48;
		assert.equal(parseJson(frame.subarray(0, -1)), 0);
		assert.throws(() => parseJson(frame));
		const key = '😀'.repeat(256);
		assert.deepEqual(parseJson(Buffer.from(`{"${key}":1}`)), { [key]: 1 });
		assert.throws(() => parseJson(Buffer.from(`{"${key}a":1}`)));
	});

	test('accepts 64 levels and rejects the next container', () => {
		const nested = '['.repeat(64) + '0' + ']'.repeat(64);
		assert.deepEqual(parseJson(Buffer.from(nested)), JSON.parse(nested));
		assert.throws(() => parseJson(Buffer.from(`[${nested}]`)));
	});

	test('counts keys and containers in the 100,000 token budget', () => {
		const prefix = '{"values":[' + '0,'.repeat(99_996);
		assert.equal(
			(parseJson(Buffer.from(prefix + '0]}')) as { values: number[] }).values.length,
			99_997
		);
		assert.throws(() => parseJson(Buffer.from(prefix + '0,0]}')));
	});
});

test('JSON equality ignores key order but preserves array order and missing fields', () => {
	assert.ok(sameJson({ a: [{ x: 1, y: 2 }], b: null }, { b: null, a: [{ y: 2, x: 1 }] }));
	assert.ok(!sameJson({ a: null }, {}));
	assert.ok(!sameJson([1, 2], [2, 1]));
	assert.ok(!sameJson([], {}));
	const cycle: unknown[] = [];
	cycle.push(cycle);
	assert.ok(!sameJson(cycle, cycle));
});
