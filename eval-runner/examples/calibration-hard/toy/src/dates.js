// Billing dates. Every date is a UTC day: "2026-03-31". Local time never enters the billing code.

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseDay(text) {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (!match) throw new Error(`not a day: ${text}`);
	const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
	if (date.toISOString().slice(0, 10) !== text) throw new Error(`no such day: ${text}`);
	return date;
}

export const formatDay = (date) => date.toISOString().slice(0, 10);

export function daysInMonth(year, month) {
	return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

// The same day of the month, n months later. When that day does not exist (31 January + 1 month), the last day of the
// month comes instead.
export function addMonths(date, months) {
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth() + months;
	const targetYear = year + Math.floor(month / 12);
	const targetMonth = ((month % 12) + 12) % 12;
	const day = Math.min(date.getUTCDate(), daysInMonth(targetYear, targetMonth));
	return new Date(Date.UTC(targetYear, targetMonth, day));
}

export function endOfMonth(date) {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
}

// Whole days from a to b. b before a gives a negative count.
export function daysBetween(a, b) {
	return Math.round((b.getTime() - a.getTime()) / DAY_MS);
}

// The billing period that holds a day, for a plan that renews on `anchor` (a day of the month, 1 to 31).
export function periodOf(date, anchor) {
	let start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), Math.min(anchor, daysInMonth(date.getUTCFullYear(), date.getUTCMonth()))));
	if (start > date) {
		const previous = addMonths(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)), -1);
		start = new Date(Date.UTC(previous.getUTCFullYear(), previous.getUTCMonth(), Math.min(anchor, daysInMonth(previous.getUTCFullYear(), previous.getUTCMonth()))));
	}
	const next = addMonths(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)), 1);
	const end = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), Math.min(anchor, daysInMonth(next.getUTCFullYear(), next.getUTCMonth()))));
	return { start, end };
}

// The share of a period that remains after a day, for a proration. The end day is not part of the period.
export function remainingShare(date, period) {
	const total = daysBetween(period.start, period.end);
	const left = daysBetween(date, period.end);
	return Math.max(0, Math.min(1, left / total));
}
