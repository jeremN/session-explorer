// The sessions of the subagents, by the id of the session that started them. A subagent of a subagent belongs to the
// root. A session whose parent is absent is a root.
export function families(parentOf: ReadonlyMap<string, string>): Map<string, string[]> {
	const rootOf = (id: string, met = new Set<string>()): string => {
		const parent = parentOf.get(id)!;
		met.add(id);
		// Sessions that name each other as parent: one of them is the root, the same for all.
		if (met.has(parent)) return [...met].sort()[0];
		return parentOf.has(parent) ? rootOf(parent, met) : id;
	};
	const found = new Map<string, string[]>();
	for (const id of parentOf.keys()) {
		const root = rootOf(id);
		found.set(root, [...(found.get(root) ?? []), ...(root === id ? [] : [id])]);
	}
	return found;
}
