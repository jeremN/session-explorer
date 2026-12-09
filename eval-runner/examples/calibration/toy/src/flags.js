// A feature flag from the environment. Only "1", "true" and "yes" turn it on.
const ON = new Set(['1', 'true', 'yes']);

export function flag(env, name) {
	const value = env[name];
	if (value === undefined) return false;
	return ON.has(value.trim().toLowerCase());
}
