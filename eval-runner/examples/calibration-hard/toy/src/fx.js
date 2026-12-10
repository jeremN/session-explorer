// Currency conversion. A rate is an integer count of millionths: 1.0832 is 1_083_200. Rates never travel as floats.

const SCALE = 1_000_000;

export function rateFromText(text) {
	const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(text).trim());
	if (!match) throw new Error(`not a rate: ${text}`);
	return Number(match[1]) * SCALE + Number((match[2] ?? '').padEnd(6, '0'));
}

// Converts cents with a rate in millionths, rounding half away from zero.
export function convert(value, rate) {
	if (!Number.isInteger(value) || !Number.isInteger(rate)) throw new TypeError('convert takes integer cents and an integer rate');
	const product = BigInt(value) * BigInt(rate);
	const half = BigInt(SCALE / 2);
	const rounded = product >= 0n ? (product + half) / BigInt(SCALE) : -((-product + half) / BigInt(SCALE));
	return Number(rounded);
}

// The rate table of a day: { "EUR>USD": 1_083_200 }. The inverse rate is computed when only one way is known.
export function lookup(table, from, to) {
	if (from === to) return SCALE;
	const direct = table[`${from}>${to}`];
	if (direct !== undefined) return direct;
	const inverse = table[`${to}>${from}`];
	if (inverse === undefined) throw new Error(`no rate from ${from} to ${to}`);
	return Math.round((SCALE * SCALE) / inverse);
}
