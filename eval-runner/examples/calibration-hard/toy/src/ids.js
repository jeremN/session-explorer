// Invoice numbers: "INV-2026-000123-7". The last digit is a check digit (Luhn) over the year and the sequence.

export function checkDigit(digits) {
	let total = 0;
	for (let index = 0; index < digits.length; index++) {
		let digit = Number(digits[digits.length - 1 - index]);
		if (index % 2 === 0) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		total += digit;
	}
	return (10 - (total % 10)) % 10;
}

export function invoiceNumber(year, sequence) {
	if (!Number.isInteger(sequence) || sequence < 1 || sequence > 999_999) throw new Error(`sequence out of range: ${sequence}`);
	const body = `${year}${String(sequence).padStart(6, '0')}`;
	return `INV-${year}-${String(sequence).padStart(6, '0')}-${checkDigit(body)}`;
}

export function parseInvoiceNumber(text) {
	const match = /^INV-(\d{4})-(\d{6})-(\d)$/.exec(text);
	if (!match) return undefined;
	const [, year, sequence, digit] = match;
	if (checkDigit(`${year}${sequence}`) !== Number(digit)) return undefined;
	return { year: Number(year), sequence: Number(sequence) };
}

// A counter per year. The first number of a year is 1.
export function createSequence(start = {}) {
	const last = { ...start };
	return (year) => {
		last[year] = (last[year] ?? 0) + 1;
		return invoiceNumber(year, last[year]);
	};
}
