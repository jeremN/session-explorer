// Calls to the payment provider. `fetch` is passed in, so the tests give a fake one.

export class HttpError extends Error {
	constructor(status, body) {
		super(`the provider answered ${status}`);
		this.status = status;
		this.body = body;
	}
}

// A status worth a new try: the provider is busy or down. A 4xx is the caller's fault and never runs again.
const RETRYABLE = new Set([429, 502, 503, 504]);

export async function request(fetch, url, { method = 'GET', body, timeoutMs = 5000, retries = 2, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
	for (let tried = 0; ; tried++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetch(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal: controller.signal });
			const text = await response.text();
			if (response.ok) return text ? JSON.parse(text) : undefined;
			if (!RETRYABLE.has(response.status) || tried >= retries) throw new HttpError(response.status, text);
		} catch (error) {
			if (error instanceof HttpError || tried >= retries) throw error;
		} finally {
			clearTimeout(timer);
		}
		await sleep(200 * 2 ** tried);
	}
}

// A charge is idempotent: the same key never charges twice, even when the first answer was lost.
export function charge(fetch, { customerId, amount, idempotencyKey }) {
	if (!Number.isInteger(amount) || amount <= 0) throw new Error(`amount must be cents above 0: ${amount}`);
	return request(fetch, 'https://pay.example/charges', { method: 'POST', body: { customer: customerId, amount, key: idempotencyKey } });
}
