import { allocate, sum } from './money.js';
import { cartDiscount } from './discounts.js';
import { lineTax, taxesByRate } from './tax.js';
import { truncate } from './text.js';

const LABEL_MAX = 40;

// The default options of an invoice. Callers pass their own object, merged over a fresh copy of these.
const DEFAULTS = { currency: 'EUR', coupons: [], notes: [] };

export function invoiceOptions(options = {}) {
	return { ...DEFAULTS, coupons: [...DEFAULTS.coupons], notes: [...DEFAULTS.notes], ...options };
}

// One invoice line: a label, a unit price in cents, a quantity and a tax kind.
export function lineOf(item) {
	if (!Number.isInteger(item.unit) || item.unit < 0) throw new Error(`unit must be cents of 0 or more: ${item.unit}`);
	if (!Number.isInteger(item.quantity) || item.quantity < 1) throw new Error(`quantity must be 1 or more: ${item.quantity}`);
	return { label: truncate(item.label, LABEL_MAX), unit: item.unit, quantity: item.quantity, kind: item.kind ?? 'standard', net: item.unit * item.quantity };
}

// Builds an invoice. The discount is shared over the lines by their net, so that each line carries its tax on what the
// customer pays.
export function buildInvoice(items, customer, seller, today, options = {}) {
	const settings = invoiceOptions(options);
	const lines = items.map(lineOf);
	const discount = cartDiscount(lines, settings.coupons, today);
	const shares = allocate(discount.total, lines.map((line) => line.net || 0));
	const discounted = lines.map((line, index) => ({ ...line, discount: shares[index], net: line.net - shares[index] }));
	const taxed = discounted.map((line) => ({ ...line, tax: lineTax(line, customer, seller) }));
	const net = sum(taxed.map((line) => line.net));
	const tax = sum(taxed.map((line) => line.tax));
	return {
		currency: settings.currency,
		lines: taxed,
		discount: discount.total,
		net,
		tax,
		total: net + tax,
		taxes: taxesByRate(discounted, customer, seller),
		notes: settings.notes
	};
}

// Adds a note to an invoice and returns a new invoice: an invoice is never changed in place.
export function withNote(invoice, note) {
	return { ...invoice, notes: [...invoice.notes, note] };
}
