import { formatDay } from './dates.js';

// Revenue by month from paid invoices: { "2026-03": cents }. The month is the UTC month of the payment day.
export function revenueByMonth(invoices) {
	const months = {};
	for (const invoice of invoices) {
		if (invoice.status !== 'paid') continue;
		const month = formatDay(invoice.paidAt).slice(0, 7);
		months[month] = (months[month] ?? 0) + invoice.total;
	}
	return months;
}

// The mean of the totals, in whole cents. An empty list has no mean.
export function meanTotal(invoices) {
	if (!invoices.length) return undefined;
	return Math.round(invoices.reduce((sum, invoice) => sum + invoice.total, 0) / invoices.length);
}

// The p-th percentile (0 to 100) of the totals, by the nearest rank.
export function percentile(values, p) {
	if (!values.length) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil((p / 100) * sorted.length);
	return sorted[Math.max(0, rank - 1)];
}

// The customers who owe more than `limit` cents, the largest debt first.
export function debtors(invoices, limit) {
	const owed = new Map();
	for (const invoice of invoices) {
		if (invoice.status !== 'open') continue;
		owed.set(invoice.customerId, (owed.get(invoice.customerId) ?? 0) + invoice.total);
	}
	return [...owed.entries()].filter(([, amount]) => amount > limit).sort((a, b) => b[1] - a[1]).map(([customerId, amount]) => ({ customerId, amount }));
}
