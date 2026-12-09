// The config file of the tools: `$SESSION_EXPLORER_CONFIG`, else `~/.config/session-explorer/config.json`.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { parseOrThrow } from './zod.ts';

// The knowledge base ("brain") is set in the config file. Without it, only an unscoped qmd search counts as a brain search.
// `agents`, `prices` and `expectations` stay unknown here: their owners check them with their own messages
// (readers/index.ts agentsOf, session-explorer/build.ts ratesOf, session-explorer/expect.ts parseExpectations).
export type Config = {
	projects?: string;
	// Trajectory expectations (session-explorer/expect.ts), checked by expect.ts where they are used.
	expectations?: unknown;
	brain?: { paths?: string[]; repositories?: string[]; collections?: string[]; wikiDirectories?: string[] };
	memory?: { collections?: string[] };
	commands?: CommandPatterns;
	// eval-runner: the folders of the eval suites, and the values of the `${NAME}` variables of their specs.
	suites?: string[];
	vars?: Record<string, string>;
	// session-explorer: the agents to read, and the prices of the models that have no public Anthropic price.
	agents?: unknown;
	prices?: unknown;
	// hook-heartbeat: projects to watch besides --project.
	heartbeat?: { projects?: string[] };
};
// Regular expressions that add to the default patterns of a command class. Each one is tested on every segment of a shell call.
export type CommandPatterns = { test?: string[]; types?: string[]; lint?: string[]; build?: string[] };
export function mergeCommands(...sources: Array<CommandPatterns | undefined>): CommandPatterns {
	const merged: CommandPatterns = {};
	for (const name of ['test', 'types', 'lint', 'build'] as const) {
		const patterns = sources.flatMap((source) => source?.[name] ?? []);
		if (patterns.length) merged[name] = patterns;
	}
	return merged;
}

const object = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape, { error: (issue) => (issue.code === 'unrecognized_keys' ? 'unknown field' : 'required object') });
const strings = z.array(z.string({ error: 'required string' }).min(1, 'required string'), { error: 'required array of strings' });
const regex = z.string({ error: 'required string' }).superRefine((source, context) => {
	try {
		new RegExp(source);
	} catch {
		context.addIssue({ code: 'custom', message: `${source} is not a valid regular expression` });
	}
});
const regexes = z.array(regex, { error: 'required array of regular expressions' });

export const configSchema: z.ZodType<Config> = object({
	projects: regex.optional(),
	expectations: z.unknown().optional(),
	brain: object({ paths: regexes.optional(), repositories: regexes.optional(), collections: strings.optional(), wikiDirectories: strings.optional() }).optional(),
	memory: object({ collections: strings.optional() }).optional(),
	commands: object({ test: regexes.optional(), types: regexes.optional(), lint: regexes.optional(), build: regexes.optional() }).optional(),
	suites: z.array(z.string({ error: 'required folder path' }).min(1, 'required folder path'), { error: 'required array of folder paths' }).optional(),
	vars: z.record(z.string(), z.string({ error: 'required string' }), { error: 'required object of names to values' }).optional(),
	agents: z.unknown().optional(),
	prices: z.unknown().optional(),
	heartbeat: object({ projects: strings.optional() }).optional()
});

// Reads and checks the config file. A missing file gives the defaults. An invalid file is an error that names the
// field and the file. It changes no state: context-tracer/tracer.ts loadConfig also sets the patterns of the classification.
export function readConfig(): Config {
	const path = process.env.SESSION_EXPLORER_CONFIG ?? join(homedir(), '.config', 'session-explorer', 'config.json');
	if (!existsSync(path)) return {};
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		throw new Error(`${path}: not valid JSON`);
	}
	return parseOrThrow(configSchema, raw, 'config', (message) => new Error(`${message} (${path})`));
}
