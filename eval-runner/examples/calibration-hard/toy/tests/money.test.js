import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allocate, applyRate, formatAmount, parseAmount, sameAmount, sum } from '../src/money.js';

test('parseAmount reads whole and decimal amounts as cents', () => {
	assert.equal(parseAmount('12.34'), 1234);
	assert.equal(parseAmount('7'), 700);
	assert.equal(parseAmount('0.5'), 50);
	assert.equal(parseAmount('-0.05'), -5);
	assert.equal(parseAmount(' 3.10 '), 310);
	assert.throws(() => parseAmount('1.234'), /not an amount/);
	assert.throws(() => parseAmount('abc'), /not an amount/);
});

test('formatAmount groups thousands and keeps the sign', () => {
	assert.equal(formatAmount(123456), '1,234.56 EUR');
	assert.equal(formatAmount(-5), '-0.05 EUR');
	assert.equal(formatAmount(100_000_000, 'USD'), '1,000,000.00 USD');
	assert.throws(() => formatAmount(1.5), /integer/);
});

test('applyRate rounds half away from zero', () => {
	assert.equal(applyRate(1000, 0.2), 200);
	assert.equal(applyRate(5, 0.5), 3);
	assert.equal(applyRate(-5, 0.5), -3);
	assert.equal(applyRate(999, 0.055), 55);
});

test('allocate keeps the total and gives the rest to the first parts', () => {
	assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
	assert.deepEqual(allocate(5, [3, 1]), [4, 1]);
	assert.equal(sum(allocate(1001, [2, 3, 5])), 1001);
	assert.throws(() => allocate(10, []), /at least one/);
	assert.throws(() => allocate(10, [0, 0]), /more than 0/);
});

test('sum and sameAmount work on cents only', () => {
	assert.equal(sum([1, 2, 3]), 6);
	assert.ok(sameAmount(100, 100));
	assert.throws(() => sum([1, 0.5]), /integer/);
});
