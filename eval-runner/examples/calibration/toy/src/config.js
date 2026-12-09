// The settings of the stock client, with their defaults.
const DEFAULTS = { retries: 3, timeoutSec: 10, region: 'eu' };

export function readConfig(file) {
	const settings = { ...DEFAULTS };
	for (const key of Object.keys(DEFAULTS)) {
		if (file[key] !== undefined) settings[key] = file[key];
	}
	return settings;
}

export function retriesOf(file) {
	return readConfig(file).retries;
}
