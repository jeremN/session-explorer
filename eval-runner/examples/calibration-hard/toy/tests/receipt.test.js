import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseDay } from '../src/dates.js';
import { buildInvoice } from '../src/invoice.js';
import { receipt } from '../src/receipt.js';
import { cancelAtEnd, nextRenewal } from '../src/subscriptions.js';

const seller = { region: 'fr' };

test('the receipt aligns labels and amounts, one line per tax rate', () => {
	const invoice = buildInvoice(
		[
			{ label: 'A very long title of a book that does not fit on one line', unit: 1500, quantity: 2, kind: 'reduced' },
			{ label: 'Bookmark', unit: 300, quantity: 1 }
		],
		{ region: 'fr', business: false },
		seller,
		'2026-03-10'
	);
	const lines = receipt(invoice).split('\n');
	assert.equal(lines.length, 7);
	assert.ok(lines.every((line) => Array.from(line).length === 42), lines.join('\n'));
	assert.match(lines[0], /^2 x A very long title of a book…\s+30\.00 EUR$/);
	assert.match(lines[4], /^VAT 20\.0 %\s+0\.60 EUR$/);
	assert.match(lines[5], /^VAT 5\.5 %\s+1\.65 EUR$/);
	assert.match(lines[6], /^Total\s+35\.25 EUR$/);
});

test('renewals and cancellations follow the anchor of the plan', () => {
	const subscription = { id: 's1', anchor: 31, status: 'active' };
	assert.equal(nextRenewal(subscription, parseDay('2026-02-10')).toISOString().slice(0, 10), '2026-02-28');
	const canceling = cancelAtEnd(subscription, parseDay('2026-03-01'));
	assert.equal(canceling.status, 'canceling');
	assert.equal(canceling.endsAt.toISOString().slice(0, 10), '2026-03-31');
	assert.equal(subscription.status, 'active');
});
