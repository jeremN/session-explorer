// Money is an integer count of cents. These helpers never return a float amount.

export function cents(value) {
	if (!Number.isInteger(value)) throw new TypeError(`cents must be an integer, got ${value}`);
	return value;
}

// Parses "12.34", "-0.5" or "7" into cents. More than two decimals is an error: the caller must round first.
export function parseAmount(text) {
	const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
	if (!match) throw new Error(`not an amount: ${text}`);
	const [, sign, whole, fraction = ''] = match;
	const value = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
	return sign ? -value : value;
}

// Formats cents as "1,234.56 EUR". A negative amount keeps its sign before the digits.
export function formatAmount(value, currency = 'EUR') {
	cents(value);
	const sign = value < 0 ? '-' : '';
	const absolute = Math.abs(value);
	const whole = Math.floor(absolute / 100);
	const fraction = String(absolute % 100).padStart(2, '0');
	const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
	return `${sign}${grouped}.${fraction} ${currency}`;
}

// Multiplies cents by a rate and rounds half away from zero, as the tax office does.
export function applyRate(value, rate) {
	cents(value);
	const raw = value * rate;
	return Math.sign(raw) * Math.round(Math.abs(raw));
}

// Splits an amount into parts by weight. The parts add up to the amount: the cents left by the rounding go to the
// first parts, one each.
export function allocate(value, weights) {
	cents(value);
	if (!weights.length) throw new Error('allocate needs at least one weight');
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	if (total <= 0) throw new Error('the weights must add up to more than 0');
	const parts = weights.map((weight) => Math.floor((value * weight) / total));
	let rest = value - parts.reduce((sum, part) => sum + part, 0);
	for (let index = 0; rest > 0; index = (index + 1) % parts.length) {
		parts[index] += 1;
		rest -= 1;
	}
	return parts;
}

export function sum(values) {
	return values.reduce((total, value) => total + cents(value), 0);
}

// Two amounts are equal when their cents are equal. Never compare formatted strings.
export const sameAmount = (a, b) => cents(a) === cents(b);
