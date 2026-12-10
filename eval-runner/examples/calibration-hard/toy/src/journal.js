// A double-entry journal. Each entry moves cents from one account to another, so the sum of all balances is always 0.

export function createJournal() {
	const entries = [];
	const balances = new Map();

	function move(account, amount) {
		balances.set(account, (balances.get(account) ?? 0) + amount);
	}

	return {
		// Posts one entry. Both accounts must differ, and the amount must be whole cents above 0.
		post({ from, to, amount, memo = '', at }) {
			if (from === to) throw new Error('an entry needs two different accounts');
			if (!Number.isInteger(amount) || amount <= 0) throw new Error(`amount must be cents above 0: ${amount}`);
			const entry = Object.freeze({ id: entries.length + 1, from, to, amount, memo, at });
			entries.push(entry);
			move(from, -amount);
			move(to, amount);
			return entry;
		},
		// Posts several entries as one: if one is invalid, none is posted.
		postAll(list) {
			for (const item of list) {
				if (item.from === item.to || !Number.isInteger(item.amount) || item.amount <= 0) throw new Error('postAll: one entry is invalid, none was posted');
			}
			return list.map((item) => this.post(item));
		},
		balance(account) {
			return balances.get(account) ?? 0;
		},
		// The entries of an account, newest first.
		history(account) {
			return entries.filter((entry) => entry.from === account || entry.to === account).reverse();
		},
		trialBalance() {
			let total = 0;
			for (const value of balances.values()) total += value;
			return total;
		}
	};
}
