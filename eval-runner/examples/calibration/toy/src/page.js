// The items of one page of a list. Pages start at 1.
export function paginate(items, page, size) {
	if (!Number.isInteger(page) || page < 1) throw new RangeError('page must be an integer from 1');
	if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be an integer from 1');
	const start = (page - 1) * size;
	return items.slice(start, start + size);
}

// The count of pages for a list of `total` items.
export function pageCount(total, size) {
	return Math.max(1, Math.ceil(total / size));
}
