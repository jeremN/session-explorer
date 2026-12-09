// The last day of the month of a date, at midnight UTC. The month of `date` is 0 to 11.
export function endOfMonth(date) {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
}

// The whole days from `from` to `to`.
export function daysBetween(from, to) {
	const day = 24 * 60 * 60 * 1000;
	return Math.floor((to.getTime() - from.getTime()) / day);
}
