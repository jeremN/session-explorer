import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseDay } from '../src/dates.js';
import { debtors, meanTotal, percentile, revenueByMonth } from '../src/report.js';

const invoices = [
	{ status: 'paid', paidAt: parseDay('2026-03-31'), total: 1000, customerId: 'a' },
	{ status: 'paid', paidAt: parseDay('2026-04-01'), total: 2000, customerId: 'b' },
	{ status: 'open', total: 5000, customerId: 'a' },
	{ status: 'open', total: 700, customerId: 'b' },
	{ status: 'open', total: 600, customerId: 'a' }
];

test('revenueByMonth uses the UTC month of the payment', () => {
	assert.deepEqual(revenueByMonth(invoices), { '2026-03': 1000, '2026-04': 2000 });
});

test('meanTotal and percentile', () => {
	assert.equal(meanTotal(invoices), 1860);
	assert.equal(meanTotal([]), undefined);
	assert.equal(percentile([1, 2, 3, 4], 50), 2);
	assert.equal(percentile([1, 2, 3, 4], 100), 4);
	assert.equal(percentile([5], 0), 5);
});

test('debtors sums the open invoices, the largest first', () => {
	assert.deepEqual(debtors(invoices, 600), [{ customerId: 'a', amount: 5600 }, { customerId: 'b', amount: 700 }]);
	assert.deepEqual(debtors(invoices, 700), [{ customerId: 'a', amount: 5600 }]);
});
