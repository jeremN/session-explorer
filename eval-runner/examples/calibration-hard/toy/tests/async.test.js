import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chunks, exportAll } from '../src/batch.js';
import { createInventory, memoryStorage } from '../src/inventory.js';
import { createDeduper, sign, verify } from '../src/webhooks.js';

test('two reservations of the last units never both pass', async () => {
	const inventory = createInventory(memoryStorage({ lamp: { onHand: 3, reserved: 0 } }, 2));
	const results = await Promise.allSettled([inventory.reserve('lamp', 2), inventory.reserve('lamp', 2)]);
	assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
	assert.equal(await inventory.available('lamp'), 1);
});

test('confirm takes the units off the shelf, release frees them', async () => {
	const inventory = createInventory(memoryStorage({ pen: { onHand: 10, reserved: 0 } }));
	assert.equal(await inventory.reserve('pen', 4), 6);
	await inventory.confirm('pen', 3);
	await inventory.release('pen', 1);
	assert.equal(await inventory.available('pen'), 7);
	await assert.rejects(inventory.confirm('pen', 1), /only 0 reserved/);
	assert.throws(() => inventory.reserve('pen', 0), /units/);
});

test('webhook signatures: valid, tampered, too old', () => {
	const body = '{"id":"evt_1"}';
	const header = `t=1000,v1=${sign('secret', 1000, body)}`;
	assert.ok(verify('secret', header, body, 1100));
	assert.equal(verify('secret', header, '{"id":"evt_2"}', 1100), false);
	assert.equal(verify('other', header, body, 1100), false);
	assert.equal(verify('secret', header, body, 1400), false);
	assert.equal(verify('secret', 't=1000,v1=zz', body, 1000), false);
});

test('the deduper lets each event through once', () => {
	const fresh = createDeduper(2);
	assert.deepEqual([fresh('a'), fresh('a'), fresh('b'), fresh('c'), fresh('a')], [true, false, true, true, true]);
});

test('exportAll sends the batches in order and stops at a failure', async () => {
	assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
	const seen = [];
	const send = async (batch) => {
		await new Promise((resolve) => setTimeout(resolve, batch[0] === 1 ? 10 : 0));
		seen.push(batch[0]);
	};
	assert.equal(await exportAll([1, 2, 3, 4, 5], 2, send), 5);
	assert.deepEqual(seen, [1, 3, 5]);
	await assert.rejects(exportAll([1, 2, 3], 1, async (batch) => {
		if (batch[0] === 2) throw new Error('refused');
	}), /refused/);
});
