import { applyRate } from './money.js';

// A coupon is { code, percent } or { code, amount } (cents), with an optional minimum net and an end day.
export function couponDiscount(coupon, net, today) {
	if (coupon.endsOn && today > coupon.endsOn) return 0;
	if (coupon.minimum !== undefined && net < coupon.minimum) return 0;
	if (coupon.percent !== undefined) return applyRate(net, coupon.percent / 100);
	return Math.min(coupon.amount, net);
}

// Volume tiers: the first tier whose `from` quantity the order reaches, from the largest, gives its percent.
const TIERS = [
	{ from: 100, percent: 15 },
	{ from: 50, percent: 10 },
	{ from: 10, percent: 5 }
];

export function tierPercent(quantity) {
	for (const tier of TIERS) if (quantity >= tier.from) return tier.percent;
	return 0;
}

// The discount of a cart: the volume tier on each line, then the best coupon on what is left. Coupons never stack.
export function cartDiscount(lines, coupons, today) {
	let volume = 0;
	for (const line of lines) volume += applyRate(line.net, tierPercent(line.quantity) / 100);
	const left = lines.reduce((total, line) => total + line.net, 0) - volume;
	const best = Math.max(0, ...coupons.map((coupon) => couponDiscount(coupon, left, today)));
	return { volume, coupon: best, total: volume + best };
}
