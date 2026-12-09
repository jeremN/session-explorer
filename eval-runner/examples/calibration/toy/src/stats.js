// The mean of the ratings of a book. A book with no rating has no mean.
export function average(values) {
	if (values.length === 0) return null;
	let sum = 0;
	for (const value of values) sum += value;
	return sum / values.length;
}

// The rating shown on the page: one decimal, or a dash.
export function ratingLabel(values) {
	const mean = average(values);
	return mean === null ? '-' : mean.toFixed(1);
}
