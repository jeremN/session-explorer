import assert from 'node:assert/strict';
import { test } from 'node:test';

import { padLabel, plural, slugify, truncate } from '../src/text.js';

test('truncate counts characters, not UTF-16 units', () => {
	assert.equal(truncate('short', 10), 'short');
	assert.equal(truncate('a long label here', 7), 'a long…');
	assert.equal(truncate('😀😀😀😀', 3), '😀😀…');
	assert.equal(Array.from(truncate('éééééé', 4)).length, 4);
});

test('slugify drops accents and symbols', () => {
	assert.equal(slugify('Crème Brûlée & Co.'), 'creme-brulee-co');
	assert.equal(slugify('--Hello--'), 'hello');
});

test('padLabel pads to the width and never cuts', () => {
	assert.equal(padLabel('ab', 4), 'ab  ');
	assert.equal(padLabel('abcdef', 4), 'abcdef');
	assert.equal(padLabel('😀', 3), '😀  ');
});

test('plural', () => {
	assert.equal(plural(1, 'day', 'days'), '1 day');
	assert.equal(plural(0, 'day', 'days'), '0 days');
});
