// Checks of what a customer types in the sign-up form. Each check returns a list of problems: empty means valid.

const REGIONS = new Set(['fr', 'de', 'it', 'es', 'lu']);
const VAT = { fr: /^FR[0-9A-Z]{2}\d{9}$/, de: /^DE\d{9}$/, it: /^IT\d{11}$/, es: /^ES[0-9A-Z]\d{7}[0-9A-Z]$/, lu: /^LU\d{8}$/ };

export function checkEmail(email) {
	if (typeof email !== 'string' || email.length > 254) return ['email: too long or not text'];
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? [] : ['email: not an address'];
}

export function checkCustomer(input) {
	const problems = [];
	if (typeof input.name !== 'string' || !input.name.trim()) problems.push('name: required');
	else if (input.name.length > 100) problems.push('name: 100 characters at most');
	problems.push(...checkEmail(input.email));
	if (!REGIONS.has(input.region)) problems.push(`region: one of ${[...REGIONS].join(', ')}`);
	if (input.business) {
		const vat = String(input.vat ?? '').replace(/\s/g, '').toUpperCase();
		if (!VAT[input.region]?.test(vat)) problems.push('vat: not a VAT number of the region');
	}
	return problems;
}

// Keeps only the known fields, so that a client cannot set `credit` or `admin` through the form.
export function customerFields(input) {
	const { name, email, region, business = false, vat } = input;
	return { name: name.trim(), email: email.toLowerCase(), region, business: Boolean(business), ...(business ? { vat: String(vat).replace(/\s/g, '').toUpperCase() } : {}) };
}
