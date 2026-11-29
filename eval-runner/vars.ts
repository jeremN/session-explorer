// The `${NAME}` variables of a spec: values that differ from one machine to another (the path of a repository, of a
// package store). The local config (`vars` of ~/.config/session-explorer/config.json) gives them, then the environment.
// A name is uppercase. The runner sets the other `EVAL_*` names at run time, so they stay as they are, and so do the
// lowercase placeholders of a service (`${host}`, `${port}`). `$NAME` without braces is shell text and stays too.
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Config } from '../context-tracer/tracer.ts';
import { SpecError } from './spec.ts';

const NAME = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
const RUNTIME = (name: string) => name.startsWith('EVAL_') && name !== 'EVAL_RUNNER';

// The values of the variables: the environment, then the config over it, plus EVAL_RUNNER (this folder).
export function specVars(config: Config = {}, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const values: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined) values[name] = value;
	for (const [name, value] of Object.entries(config.vars ?? {})) values[name] = value.startsWith('~/') || value === '~' ? join(homedir(), value.slice(1)) : value;
	values.EVAL_RUNNER = import.meta.dirname;
	return values;
}

// A copy of the raw spec with each string expanded once: a value that holds `${OTHER}` is not expanded again.
export function expandVars(raw: unknown, values: Record<string, string>, file: string): unknown {
	if (typeof raw === 'string')
		return raw.replace(NAME, (whole, name: string) => {
			if (RUNTIME(name)) return whole;
			if (values[name] === undefined) throw new SpecError(`${file}: \${${name}} has no value. Set it in "vars" of the config (~/.config/session-explorer/config.json) or in the environment.`);
			return values[name];
		});
	if (Array.isArray(raw)) return raw.map((item) => expandVars(item, values, file));
	if (raw !== null && typeof raw === 'object') return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, expandVars(value, values, file)]));
	return raw;
}
