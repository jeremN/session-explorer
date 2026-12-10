import assert from 'node:assert/strict';
import { test } from 'node:test';

import { charge, HttpError, request } from '../src/http.js';

const noSleep = () => Promise.resolve();
const answer = (status, body = '') => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test('request parses JSON and tries a busy provider again', async () => {
	const statuses = [503, 200];
	const calls = [];
	const fetch = async (url, init) => {
		calls.push(init.method);
		const status = statuses.shift();
		return answer(status, status === 200 ? '{"id":"ch_1"}' : '');
	};
	assert.deepEqual(await request(fetch, 'https://pay.example/x', { sleep: noSleep }), { id: 'ch_1' });
	assert.deepEqual(calls, ['GET', 'GET']);
});

test('a 4xx never runs again', async () => {
	let calls = 0;
	const fetch = async () => {
		calls++;
		return answer(402, 'declined');
	};
	await assert.rejects(request(fetch, 'https://pay.example/x', { sleep: noSleep }), (error) => error instanceof HttpError && error.status === 402);
	assert.equal(calls, 1);
});

test('a network error runs again, then throws', async () => {
	let calls = 0;
	const fetch = async () => {
		calls++;
		throw new Error('socket hang up');
	};
	await assert.rejects(request(fetch, 'https://pay.example/x', { retries: 1, sleep: noSleep }), /socket/);
	assert.equal(calls, 2);
});

test('charge sends the idempotency key and refuses a bad amount', async () => {
	let sent;
	const fetch = async (url, init) => {
		sent = JSON.parse(init.body);
		return answer(200, '{}');
	};
	await charge(fetch, { customerId: 'c1', amount: 1500, idempotencyKey: 'k1' });
	assert.deepEqual(sent, { customer: 'c1', amount: 1500, key: 'k1' });
	assert.throws(() => charge(fetch, { customerId: 'c1', amount: 15.5, idempotencyKey: 'k2' }), /cents/);
});
