// Text helpers for labels on invoices and in the CSV export.

// Cuts a label to at most `max` characters, as a person counts them: an emoji or an accented letter is one character.
export function truncate(label, max) {
	const characters = Array.from(label);
	if (characters.length <= max) return label;
	return characters.slice(0, Math.max(0, max - 1)).join('') + '…';
}

export function slugify(text) {
	return text
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

// Pads a label to a width for the text receipt. A label longer than the width is not cut.
export function padLabel(label, width) {
	const length = Array.from(label).length;
	return length >= width ? label : label + ' '.repeat(width - length);
}

export function plural(count, one, many) {
	return `${count} ${count === 1 ? one : many}`;
}
