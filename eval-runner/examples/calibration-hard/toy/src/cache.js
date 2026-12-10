// A cache with a size limit and a time to live. The least recently used entry goes first when the cache is full.

export function createCache({ max = 100, ttlMs = 60_000, now = () => Date.now() } = {}) {
	const entries = new Map();

	function get(key) {
		const entry = entries.get(key);
		if (!entry) return undefined;
		if (now() >= entry.expires) {
			entries.delete(key);
			return undefined;
		}
		// A read makes the entry the most recent: a Map keeps the order of insertion.
		entries.delete(key);
		entries.set(key, entry);
		return entry.value;
	}

	function set(key, value) {
		entries.delete(key);
		entries.set(key, { value, expires: now() + ttlMs });
		while (entries.size > max) entries.delete(entries.keys().next().value);
	}

	// Gives the cached value, or computes it once. Two calls for the same key at the same time share one computation.
	const pending = new Map();
	async function remember(key, compute) {
		const cached = get(key);
		if (cached !== undefined) return cached;
		if (pending.has(key)) return pending.get(key);
		const promise = (async () => {
			try {
				const value = await compute();
				set(key, value);
				return value;
			} finally {
				pending.delete(key);
			}
		})();
		pending.set(key, promise);
		return promise;
	}

	return { get, set, remember, delete: (key) => entries.delete(key), get size() { return entries.size; } };
}
