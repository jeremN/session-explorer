import { formatAmount } from './money.js';
import { padLabel, truncate } from './text.js';

const WIDTH = 32;

// A text receipt for the shop printer: 42 columns, a label on the left and the amount on the right.
export function receipt(invoice) {
	const lines = [];
	for (const line of invoice.lines) {
		const amount = formatAmount(line.net, invoice.currency);
		const label = truncate(`${line.quantity} x ${line.label}`, WIDTH);
		lines.push(`${padLabel(label, WIDTH)}${amount.padStart(10)}`);
	}
	lines.push('-'.repeat(WIDTH + 10));
	lines.push(`${padLabel('Net', WIDTH)}${formatAmount(invoice.net, invoice.currency).padStart(10)}`);
	for (const { rate, tax } of invoice.taxes) lines.push(`${padLabel(`VAT ${(rate * 100).toFixed(1)} %`, WIDTH)}${formatAmount(tax, invoice.currency).padStart(10)}`);
	lines.push(`${padLabel('Total', WIDTH)}${formatAmount(invoice.total, invoice.currency).padStart(10)}`);
	return lines.join('\n');
}
