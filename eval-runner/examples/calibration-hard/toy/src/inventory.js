// Stock of the products, with reservations. A reservation holds units for a cart until it is confirmed or released.
// The storage is async (a database in production): each call awaits it.

export function createInventory(storage) {
	// One lock per product: two reservations of the same product never interleave between the read and the write.
	const locks = new Map();

	async function withLock(product, work) {
		const previous = locks.get(product) ?? Promise.resolve();
		let release;
		const current = new Promise((resolve) => (release = resolve));
		const chained = previous.then(() => current);
		locks.set(product, chained);
		await previous;
		try {
			return await work();
		} finally {
			release();
			if (locks.get(product) === chained) locks.delete(product);
		}
	}

	return {
		async available(product) {
			const stock = await storage.read(product);
			return stock.onHand - stock.reserved;
		},
		// Reserves units, or throws when not enough are left. Returns the units still free after the reservation.
		reserve(product, units) {
			if (!Number.isInteger(units) || units < 1) throw new Error(`units must be 1 or more: ${units}`);
			return withLock(product, async () => {
				const stock = await storage.read(product);
				if (stock.onHand - stock.reserved < units) throw new Error(`only ${stock.onHand - stock.reserved} left of ${product}`);
				await storage.write(product, { ...stock, reserved: stock.reserved + units });
				return stock.onHand - stock.reserved - units;
			});
		},
		release(product, units) {
			return withLock(product, async () => {
				const stock = await storage.read(product);
				await storage.write(product, { ...stock, reserved: Math.max(0, stock.reserved - units) });
			});
		},
		// The order is paid: the reserved units leave the shelf.
		confirm(product, units) {
			return withLock(product, async () => {
				const stock = await storage.read(product);
				if (stock.reserved < units) throw new Error(`confirm ${units} of ${product}: only ${stock.reserved} reserved`);
				await storage.write(product, { onHand: stock.onHand - units, reserved: stock.reserved - units });
			});
		}
	};
}

// A storage in memory with a delay, for the tests and the demo.
export function memoryStorage(initial, delayMs = 0) {
	const data = new Map(Object.entries(initial).map(([product, stock]) => [product, { ...stock }]));
	const pause = () => new Promise((resolve) => setTimeout(resolve, delayMs));
	return {
		async read(product) {
			await pause();
			const stock = data.get(product);
			if (!stock) throw new Error(`unknown product ${product}`);
			return { ...stock };
		},
		async write(product, stock) {
			await pause();
			data.set(product, { ...stock });
		}
	};
}
