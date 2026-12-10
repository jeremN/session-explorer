import { createHmac, timingSafeEqual } from 'node:crypto';

// Webhooks of the payment provider. The provider signs "<timestamp>.<body>" with HMAC-SHA256 and the shared secret, and
// sends "t=<timestamp>,v1=<hex>". A signature older than the tolerance is refused, so a captured call cannot be replayed.

export function sign(secret, timestamp, body) {
	return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function parseHeader(header) {
	const parts = Object.fromEntries(String(header).split(',').map((part) => part.split('=', 2)));
	const timestamp = Number(parts.t);
	if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) return undefined;
	return { timestamp, signature: parts.v1 };
}

export function verify(secret, header, body, nowSec, toleranceSec = 300) {
	const parsed = parseHeader(header);
	if (!parsed) return false;
	if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) return false;
	const expected = Buffer.from(sign(secret, parsed.timestamp, body), 'hex');
	const given = Buffer.from(parsed.signature, 'hex');
	return expected.length === given.length && timingSafeEqual(expected, given);
}

// Each event is handled once: the provider can send the same event twice.
export function createDeduper(max = 10_000) {
	const seen = new Set();
	return (eventId) => {
		if (seen.has(eventId)) return false;
		seen.add(eventId);
		if (seen.size > max) seen.delete(seen.values().next().value);
		return true;
	};
}
