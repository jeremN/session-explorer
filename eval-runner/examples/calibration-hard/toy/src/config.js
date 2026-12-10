// The settings of the billing service: defaults, then the config file, then the environment.

const DEFAULTS = Object.freeze({ seller: Object.freeze({ region: 'fr', name: 'Ledger SARL' }), currency: 'EUR', reminderDays: 14, maxRetries: 2, sandbox: true });

function numberOf(text, name) {
	const value = Number(text);
	if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number of 0 or more: ${text}`);
	return value;
}

// "true", "1" and "yes" are true; "false", "0", "no" and "" are false; anything else is an error.
export function booleanOf(text, name) {
	const value = String(text).trim().toLowerCase();
	if (['true', '1', 'yes'].includes(value)) return true;
	if (['false', '0', 'no', ''].includes(value)) return false;
	throw new Error(`${name} must be true or false: ${text}`);
}

export function loadSettings(file = {}, env = {}) {
	const settings = { ...DEFAULTS, ...file, seller: { ...DEFAULTS.seller, ...file.seller } };
	if (env.LEDGER_REMINDER_DAYS !== undefined) settings.reminderDays = numberOf(env.LEDGER_REMINDER_DAYS, 'LEDGER_REMINDER_DAYS');
	if (env.LEDGER_MAX_RETRIES !== undefined) settings.maxRetries = numberOf(env.LEDGER_MAX_RETRIES, 'LEDGER_MAX_RETRIES');
	if (env.LEDGER_SANDBOX !== undefined) settings.sandbox = booleanOf(env.LEDGER_SANDBOX, 'LEDGER_SANDBOX');
	return settings;
}
