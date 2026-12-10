import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCache } from '../src/cache.js';
import { createQueue, runAll } from '../src/queue.js';

const noSleep = () => Promise.resolve();

test('the queue never runs more jobs than its concurrency', async () => {
	const queue = createQueue({ concurrency: 2, sleep: noSleep });
	let active = 0;
	let peak = 0;
	const job = (value) => async () => {
		active++;
		peak = Math.max(peak, active);
		await new Promise((resolve) => setTimeout(resolve, 5));
		active--;
		return value;
	};
	assert.deepEqual(await runAll(queue, [1, 2, 3, 4, 5].map(job)), [1, 2, 3, 4, 5]);
	assert.equal(peak, 2);
});

test('a failed job runs again, then rejects after the retries', async () => {
	const queue = createQueue({ retries: 2, sleep: noSleep });
	let calls = 0;
	assert.equal(await queue.push(async () => (++calls < 3 ? Promise.reject(new Error('busy')) : 'done')), 'done');
	calls = 0;
	await assert.rejects(queue.push(async () => {
		calls++;
		throw new Error('down');
	}), /down/);
	assert.equal(calls, 3);
});

test('the cache expires entries and drops the least recently used', () => {
	let clock = 0;
	const cache = createCache({ max: 2, ttlMs: 100, now: () => clock });
	cache.set('a', 1);
	cache.set('b', 2);
	cache.get('a');
	cache.set('c', 3);
	assert.equal(cache.get('b'), undefined);
	assert.equal(cache.get('a'), 1);
	clock = 100;
	assert.equal(cache.get('a'), undefined);
});

test('remember computes once for two calls at the same time', async () => {
	const cache = createCache();
	let calls = 0;
	const compute = async () => {
		calls++;
		await new Promise((resolve) => setTimeout(resolve, 5));
		return 'value';
	};
	const [a, b] = await Promise.all([cache.remember('k', compute), cache.remember('k', compute)]);
	assert.deepEqual([a, b, calls], ['value', 'value', 1]);
	assert.equal(await cache.remember('k', compute), 'value');
	assert.equal(calls, 1);
});
