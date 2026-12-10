import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkCustomer, checkEmail, customerFields } from '../src/validate.js';
import { createStore, pageOf } from '../src/store.js';

test('the store keeps copies and updates its index', () => {
	const store = createStore('region');
	const record = { id: 'c1', region: 'fr', tags: ['a'] };
	store.put(record);
	record.tags.push('b');
	assert.deepEqual(store.get('c1').tags, ['a']);
	store.put({ id: 'c1', region: 'de', tags: [] });
	assert.deepEqual(store.findBy('fr'), []);
	assert.equal(store.findBy('de').length, 1);
	assert.ok(store.remove('c1'));
	assert.equal(store.size, 0);
	assert.deepEqual(store.findBy('de'), []);
});

test('pageOf cuts a list into pages', () => {
	const items = Array.from({ length: 25 }, (_, index) => index);
	assert.deepEqual(pageOf(items, 3, 10), { items: [20, 21, 22, 23, 24], page: 3, pages: 3, total: 25 });
	assert.deepEqual(pageOf([], 1, 10), { items: [], page: 1, pages: 1, total: 0 });
	assert.throws(() => pageOf(items, 0, 10), /page/);
});

test('checkCustomer names each problem', () => {
	assert.deepEqual(checkCustomer({ name: 'Ada', email: 'ada@example.org', region: 'fr' }), []);
	assert.deepEqual(checkCustomer({ name: ' ', email: 'nope', region: 'xx' }), ['name: required', 'email: not an address', 'region: one of fr, de, it, es, lu']);
	assert.deepEqual(checkCustomer({ name: 'Firm', email: 'a@b.de', region: 'de', business: true, vat: 'DE 123456789' }), []);
	assert.deepEqual(checkCustomer({ name: 'Firm', email: 'a@b.de', region: 'de', business: true, vat: 'FR123' }), ['vat: not a VAT number of the region']);
	assert.deepEqual(checkEmail('a@b'), ['email: not an address']);
});

test('customerFields keeps only the known fields', () => {
	assert.deepEqual(customerFields({ name: ' Ada ', email: 'ADA@Example.org', region: 'fr', admin: true, credit: 1e6 }), { name: 'Ada', email: 'ada@example.org', region: 'fr', business: false });
});
