// The config file of the tools: `$SESSION_EXPLORER_CONFIG`, else `~/.config/session-explorer/config.json`.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The knowledge base ("brain") is set in the config file. Without it, only an unscoped qmd search counts as a brain search.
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

// Reads the config file. A missing file gives the defaults. It changes no state: context-tracer/tracer.ts loadConfig also
// sets the patterns of the classification.
export function readConfig(): Config {
	const path = process.env.SESSION_EXPLORER_CONFIG ?? join(homedir(), '.config', 'session-explorer', 'config.json');
	return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}
