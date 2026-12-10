import { applyRate } from './money.js';

// The VAT rate of each region, as a fraction. A region not in the table has no VAT.
const RATES = { fr: 0.2, de: 0.19, it: 0.22, es: 0.21, lu: 0.17 };
// Reduced rates for books and food, by region.
const REDUCED = { fr: 0.055, de: 0.07, it: 0.04, es: 0.04, lu: 0.03 };

export function rateOf(region, kind = 'standard') {
	const table = kind === 'reduced' ? REDUCED : RATES;
	return table[region] ?? 0;
}

// The tax of one line. A business customer in another region pays no VAT (reverse charge).
export function lineTax(line, customer, seller) {
	if (customer.business && customer.region !== seller.region) return 0;
	return applyRate(line.net, rateOf(customer.region, line.kind));
}

// The taxes of an invoice, by rate, so that the invoice can show one total per rate.
export function taxesByRate(lines, customer, seller) {
	const totals = new Map();
	for (const line of lines) {
		const rate = customer.business && customer.region !== seller.region ? 0 : rateOf(customer.region, line.kind);
		totals.set(rate, (totals.get(rate) ?? 0) + lineTax(line, customer, seller));
	}
	return [...totals.entries()].sort((a, b) => b[0] - a[0]).map(([rate, tax]) => ({ rate, tax }));
}
