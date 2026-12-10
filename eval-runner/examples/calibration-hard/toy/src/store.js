// An in-memory store of records with an index on one field, and pages of results.

export function createStore(indexField) {
	const records = new Map();
	const index = new Map();

	function unindex(record) {
		const ids = index.get(record[indexField]);
		if (!ids) return;
		ids.delete(record.id);
		if (!ids.size) index.delete(record[indexField]);
	}

	return {
		put(record) {
			if (!record.id) throw new Error('a record needs an id');
			const old = records.get(record.id);
			if (old) unindex(old);
			const copy = structuredClone(record);
			records.set(copy.id, copy);
			if (!index.has(copy[indexField])) index.set(copy[indexField], new Set());
			index.get(copy[indexField]).add(copy.id);
			return structuredClone(copy);
		},
		get(id) {
			const record = records.get(id);
			return record ? structuredClone(record) : undefined;
		},
		remove(id) {
			const record = records.get(id);
			if (!record) return false;
			unindex(record);
			return records.delete(id);
		},
		findBy(value) {
			return [...(index.get(value) ?? [])].map((id) => structuredClone(records.get(id)));
		},
		get size() {
			return records.size;
		},
		all() {
			return [...records.values()].map((record) => structuredClone(record));
		}
	};
}

// A page of a sorted list. `page` starts at 1. The last page can be shorter.
export function pageOf(items, page, size) {
	if (!Number.isInteger(page) || page < 1) throw new Error(`page must be 1 or more: ${page}`);
	if (!Number.isInteger(size) || size < 1) throw new Error(`size must be 1 or more: ${size}`);
	const start = (page - 1) * size;
	return { items: items.slice(start, start + size), page, pages: Math.max(1, Math.ceil(items.length / size)), total: items.length };
}
