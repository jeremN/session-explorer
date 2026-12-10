import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addMonths, daysBetween, daysInMonth, endOfMonth, formatDay, parseDay, periodOf, remainingShare } from '../src/dates.js';

const day = parseDay;

test('parseDay refuses a day that does not exist', () => {
	assert.equal(formatDay(day('2026-02-28')), '2026-02-28');
	assert.throws(() => day('2026-02-30'), /no such day/);
	assert.throws(() => day('2026-2-3'), /not a day/);
});

test('daysInMonth knows leap years', () => {
	assert.equal(daysInMonth(2024, 1), 29);
	assert.equal(daysInMonth(2026, 1), 28);
	assert.equal(daysInMonth(2026, 11), 31);
});

test('addMonths keeps the day or takes the last day of a short month', () => {
	assert.equal(formatDay(addMonths(day('2026-01-31'), 1)), '2026-02-28');
	assert.equal(formatDay(addMonths(day('2026-03-15'), -3)), '2025-12-15');
	assert.equal(formatDay(addMonths(day('2026-11-30'), 14)), '2028-01-30');
});

test('endOfMonth and daysBetween', () => {
	assert.equal(formatDay(endOfMonth(day('2024-02-10'))), '2024-02-29');
	assert.equal(daysBetween(day('2026-03-01'), day('2026-03-31')), 30);
	assert.equal(daysBetween(day('2026-03-31'), day('2026-03-01')), -30);
});

test('periodOf finds the period of a day for an anchor', () => {
	const { start, end } = periodOf(day('2026-03-10'), 15);
	assert.deepEqual([formatDay(start), formatDay(end)], ['2026-02-15', '2026-03-15']);
	const late = periodOf(day('2026-02-28'), 31);
	assert.deepEqual([formatDay(late.start), formatDay(late.end)], ['2026-02-28', '2026-03-31']);
	const same = periodOf(day('2026-03-15'), 15);
	assert.deepEqual([formatDay(same.start), formatDay(same.end)], ['2026-03-15', '2026-04-15']);
});

test('remainingShare is between 0 and 1', () => {
	const period = { start: day('2026-03-01'), end: day('2026-03-31') };
	assert.equal(remainingShare(day('2026-03-01'), period), 1);
	assert.equal(remainingShare(day('2026-03-16'), period), 0.5);
	assert.equal(remainingShare(day('2026-04-10'), period), 0);
});
