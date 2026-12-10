import { formatDay } from './dates.js';

// A cell of a CSV file. A cell with a comma, a quote or a line break is quoted, and its quotes doubled. A text cell
// that starts with = + - or @ gets a leading quote mark, so that a spreadsheet does not run it as a formula. A number
// stays a number: a credit note has a negative amount.
export function cell(value) {
	let text = value === undefined || value === null ? '' : String(value);
	if (typeof value === 'string' && /^[=+\-@]/.test(text)) text = `'${text}`;
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function row(values) {
	return values.map(cell).join(',');
}

// The invoices as CSV, one line per invoice, amounts in cents.
export function invoicesCsv(invoices) {
	const lines = [row(['number', 'customer', 'issued', 'net', 'tax', 'total', 'status'])];
	for (const invoice of invoices) lines.push(row([invoice.number, invoice.customerName, formatDay(invoice.issuedAt), invoice.net, invoice.tax, invoice.total, invoice.status]));
	return lines.join('\r\n') + '\r\n';
}
