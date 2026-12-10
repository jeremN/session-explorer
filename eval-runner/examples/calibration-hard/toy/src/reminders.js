import { addMonths, daysBetween, formatDay } from './dates.js';
import { formatAmount } from './money.js';
import { plural } from './text.js';

// The open invoices that need a reminder today: due for `reminderDays` days or more, and not reminded in the last
// `reminderDays` days.
export function dueReminders(invoices, today, reminderDays) {
	return invoices.filter((invoice) => {
		if (invoice.status !== 'open') return false;
		const late = daysBetween(invoice.dueAt, today);
		if (late < reminderDays) return false;
		return !invoice.remindedAt || daysBetween(invoice.remindedAt, today) >= reminderDays;
	});
}

export function reminderText(invoice, today) {
	const late = daysBetween(invoice.dueAt, today);
	return `Invoice ${invoice.number} of ${formatAmount(invoice.total, invoice.currency)} was due on ${formatDay(invoice.dueAt)}: ${plural(late, 'day', 'days')} late.`;
}

// The day an invoice is due: 30 days after the issue for a person, the end of the next month for a business.
export function dueDay(issuedAt, business) {
	if (!business) return new Date(issuedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
	const next = addMonths(new Date(Date.UTC(issuedAt.getUTCFullYear(), issuedAt.getUTCMonth(), 1)), 1);
	return new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0));
}

// Sends the reminders one by one and records the day of each. A failed send keeps the invoice for the next day.
export async function sendReminders(invoices, today, reminderDays, send, save) {
	const sent = [];
	for (const invoice of dueReminders(invoices, today, reminderDays)) {
		try {
			await send(invoice, reminderText(invoice, today));
		} catch {
			// The next run tries again: the invoice keeps its old remindedAt.
			continue;
		}
		await save({ ...invoice, remindedAt: today });
		sent.push(invoice.number);
	}
	return sent;
}
