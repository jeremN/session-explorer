import assert from 'node:assert/strict';
import { test } from 'node:test';

import { count, isObject, text } from './guards.ts';

test('isObject: a plain object only', () => {
	assert.equal(isObject({}), true);
	assert.equal(isObject({ a: 1 }), true);
	for (const value of [null, undefined, [], 'x', 1, true]) assert.equal(isObject(value), false);
});

test('text: a string, else empty', () => {
	assert.equal(text('a'), 'a');
	for (const value of [null, undefined, 1, {}, []]) assert.equal(text(value), '');
});

test('count: a finite number, else 0', () => {
	assert.equal(count(3), 3);
	assert.equal(count(-1.5), -1.5);
	for (const value of [NaN, Infinity, '3', null, undefined]) assert.equal(count(value), 0);
});
