import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseDay } from '../src/dates.js';
import { cartDiscount, couponDiscount, tierPercent } from '../src/discounts.js';
import { buildInvoice, invoiceOptions, lineOf, withNote } from '../src/invoice.js';
import { lineTax, rateOf, taxesByRate } from '../src/tax.js';

const seller = { region: 'fr' };
const person = { region: 'fr', business: false };
const today = '2026-03-10';

test('rateOf and lineTax, with the reverse charge for a business of another region', () => {
	assert.equal(rateOf('fr'), 0.2);
	assert.equal(rateOf('fr', 'reduced'), 0.055);
	assert.equal(rateOf('xx'), 0);
	assert.equal(lineTax({ net: 1000, kind: 'standard' }, person, seller), 200);
	assert.equal(lineTax({ net: 1000, kind: 'standard' }, { region: 'de', business: true }, seller), 0);
	assert.equal(lineTax({ net: 1000, kind: 'standard' }, { region: 'de', business: false }, seller), 190);
});

test('taxesByRate gives one total per rate, the highest rate first', () => {
	const lines = [{ net: 1000, kind: 'standard' }, { net: 2000, kind: 'reduced' }, { net: 500, kind: 'standard' }];
	assert.deepEqual(taxesByRate(lines, person, seller), [{ rate: 0.2, tax: 300 }, { rate: 0.055, tax: 110 }]);
});

test('coupons and tiers', () => {
	assert.equal(couponDiscount({ code: 'A', percent: 10 }, 5000, today), 500);
	assert.equal(couponDiscount({ code: 'B', amount: 800 }, 500, today), 500);
	assert.equal(couponDiscount({ code: 'C', amount: 800, minimum: 10_000 }, 5000, today), 0);
	assert.equal(couponDiscount({ code: 'D', percent: 10, endsOn: '2026-03-09' }, 5000, today), 0);
	assert.equal(couponDiscount({ code: 'E', percent: 10, endsOn: '2026-03-10' }, 5000, today), 500);
	assert.deepEqual([tierPercent(9), tierPercent(10), tierPercent(50), tierPercent(500)], [0, 5, 10, 15]);
	const cart = cartDiscount([{ net: 10_000, quantity: 10 }], [{ code: 'A', percent: 10 }, { code: 'B', amount: 2000 }], today);
	assert.deepEqual(cart, { volume: 500, coupon: 2000, total: 2500 });
});

test('lineOf checks the unit and the quantity', () => {
	assert.deepEqual(lineOf({ label: 'Book', unit: 1250, quantity: 2 }), { label: 'Book', unit: 1250, quantity: 2, kind: 'standard', net: 2500 });
	assert.throws(() => lineOf({ label: 'x', unit: 12.5, quantity: 1 }), /cents/);
	assert.throws(() => lineOf({ label: 'x', unit: 100, quantity: 0 }), /quantity/);
});

test('buildInvoice shares the discount over the lines and taxes what the customer pays', () => {
	const invoice = buildInvoice(
		[
			{ label: 'Novel', unit: 2000, quantity: 1, kind: 'reduced' },
			{ label: 'Lamp', unit: 6000, quantity: 1 }
		],
		person,
		seller,
		today,
		{ coupons: [{ code: 'TEN', percent: 10 }] }
	);
	assert.equal(invoice.discount, 800);
	assert.deepEqual(invoice.lines.map((line) => [line.net, line.tax]), [[1800, 99], [5400, 1080]]);
	assert.equal(invoice.net, 7200);
	assert.equal(invoice.tax, 1179);
	assert.equal(invoice.total, 8379);
	assert.deepEqual(invoice.taxes, [{ rate: 0.2, tax: 1080 }, { rate: 0.055, tax: 99 }]);
});

test('invoiceOptions gives a fresh copy, and withNote never changes the invoice', () => {
	const a = invoiceOptions();
	a.notes.push('x');
	assert.deepEqual(invoiceOptions().notes, []);
	const invoice = buildInvoice([{ label: 'Pen', unit: 100, quantity: 1 }], person, seller, today);
	const noted = withNote(invoice, 'thanks');
	assert.deepEqual(invoice.notes, []);
	assert.deepEqual(noted.notes, ['thanks']);
});
