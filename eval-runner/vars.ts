// The `${NAME}` variables of a spec: values that differ from one machine to another (the path of a repository, of a
// package store). Only the local config gives them (`vars` of ~/.config/session-explorer/config.json), plus
// EVAL_RUNNER. A name is uppercase. Other `${NAME}` text stays as it is when it can be shell text: a name of the
// environment (`${PWD}`, `${HOME}`: the shell expands it when the command runs), a runtime `EVAL_*` name, a lowercase
// placeholder of a service (`${host}`). `$${NAME}` writes a literal `${NAME}`. Any other name is an error, so a typo
// does not reach a run.
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readConfig } from '../core/config.ts';
import type { Config } from '../core/config.ts';
import { SpecError } from './spec-error.ts';

const NAME = /\$?\$\{([A-Z_][A-Z0-9_]*)\}/g;
const RUNTIME = (name: string) => name.startsWith('EVAL_') && name !== 'EVAL_RUNNER';

// The config file for the runner: an invalid file is a spec error, with exit code 2.
export function runnerConfig(): Config {
	try {
		return readConfig();
	} catch (error) {
		throw new SpecError((error as Error).message);
	}
}

// The values of the variables: `vars` of the config, plus EVAL_RUNNER (this folder).
export function specVars(config: Config = {}): Record<string, string> {
	const values: Record<string, string> = {};
	for (const [name, value] of Object.entries(config.vars ?? {})) {
		values[name] = value.startsWith('~/') || value === '~' ? join(homedir(), value.slice(1)) : value;
	}
	values.EVAL_RUNNER = import.meta.dirname;
	return values;
}

// A copy of the raw spec with each string expanded once: a value that holds `${OTHER}` is not expanded again.
export function expandVars(raw: unknown, values: Record<string, string>, file: string, env: NodeJS.ProcessEnv = process.env): unknown {
	if (typeof raw === 'string')
		return raw.replace(NAME, (whole, name: string) => {
			if (whole.startsWith('$$')) return whole.slice(1);
			if (values[name] !== undefined) return values[name];
			if (RUNTIME(name) || env[name] !== undefined) return whole;
			throw new SpecError(`${file}: \${${name}} has no value. Set it in "vars" of the config (~/.config/session-explorer/config.json), or write $\${${name}} for the text \${${name}}.`);
		});
	if (Array.isArray(raw)) return raw.map((item) => expandVars(item, values, file, env));
	if (raw !== null && typeof raw === 'object') return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, expandVars(value, values, file, env)]));
	return raw;
}

// The variables that the raw text of a spec names, with their values. EVAL_RUNNER is the folder of the runner: it is left out.
export function usedVars(text: string, values: Record<string, string>): Record<string, string> {
	const used: Record<string, string> = {};
	for (const [whole, name] of text.matchAll(NAME)) if (!whole.startsWith('$$') && name !== 'EVAL_RUNNER' && values[name] !== undefined) used[name] = values[name];
	return used;
}
