// Sends records to the accounting service in batches. The batches go one after the other, in order: the service
// needs the invoices of a day before their payments.

export function chunks(items, size) {
	if (!Number.isInteger(size) || size < 1) throw new Error(`size must be 1 or more: ${size}`);
	const result = [];
	for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
	return result;
}

// Returns the number of records sent. A failed batch stops the export: the next run starts again from that batch.
export async function exportAll(records, size, send, onProgress = () => {}) {
	let sent = 0;
	for (const batch of chunks(records, size)) {
		await send(batch);
		sent += batch.length;
		onProgress(sent, records.length);
	}
	return sent;
}
