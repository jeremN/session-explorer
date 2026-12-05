// Agent adapters: how to start each agent CLI, and how to read what it printed. Claude Code writes its own transcript.
// Codex and opencode print JSON events: the adapter turns them into entries in the Claude Code transcript format, so the
// session-explorer pipeline scores every agent the same way.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { unwrapShell } from '../readers/codex.ts';
import { readGrok } from '../readers/grok.ts';
import { OPENCODE_TOOLS } from '../readers/opencode.ts';
import { costOf, modelKey } from '../session-explorer/price.ts';
import type { Rate } from '../session-explorer/price.ts';
import { AGENT_ENV, buildCommand } from './command.ts';
import type { Context, GeneratedFile } from './command.ts';
import type { AgentName, Config } from './spec.ts';

export type Invocation = { args: string[]; files: GeneratedFile[]; env: Record<string, string>; input: string };
// What a finished agent process says about the run. `entries` is undefined when the agent writes its own transcript.
export type Outcome = { costUsd: number | null; isError: boolean; budget: boolean; entries?: unknown[]; note?: string };

// The file the agent reads its project instructions from. The `claudeMd` of a config is written under this name.
export const INSTRUCTION_FILE: Record<AgentName, string> = { claude: 'CLAUDE.md', codex: 'AGENTS.md', opencode: 'AGENTS.md', grok: 'AGENTS.md' };

const NO_MODEL = { codex: 'codex-default', opencode: 'opencode-default', grok: 'grok-default' };

// A private folder for the agent home. The caller removes it after the run.
function privateDir(prefix: string) {
	// Grok refuses a home that goes through a link, and the temp folder of macOS does (/var).
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	chmodSync(dir, 0o700);
	return dir;
}

// ---------- Claude Code ----------

export function claudeInvocation(config: Config, context: Context, prompt: string): Invocation {
	const { args, files, env } = buildCommand(config, context);
	return { args, files, env, input: prompt };
}

export function claudeOutcome(stdout: string): Outcome {
	let result: { is_error?: boolean; subtype?: string; total_cost_usd?: number } | undefined;
	try {
		result = JSON.parse(stdout);
	} catch {
		// A killed process prints no result.
	}
	const costUsd = typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null;
	return { costUsd, isError: Boolean(result?.is_error), budget: Boolean(result?.is_error && /budget/.test(result.subtype ?? '')) };
}

// ---------- Codex ----------

// The user config, rules and AGENTS.md of ~/.codex would leak into every run. The agent gets a new CODEX_HOME that
// holds only the login.
export function codexHome(source = process.env.CODEX_HOME ?? join(homedir(), '.codex')) {
	const home = privateDir('eval-runner-codex-');
	if (existsSync(join(source, 'auth.json'))) copyFileSync(join(source, 'auth.json'), join(home, 'auth.json'));
	return home;
}

// `workspace-write`: the shell writes only in the clone, with no network. The prompt goes on stdin (`-`): Codex reads
// stdin to its end, so the runner must close it.
// In a container, the container is the boundary: `danger-full-access` (see container.ts).
export function codexInvocation(config: Config, home: string, prompt: string, sandbox: 'workspace-write' | 'danger-full-access' = 'workspace-write'): Invocation {
	const args = ['exec', '--json', '--sandbox', sandbox, '--ephemeral', '--ignore-rules', '--skip-git-repo-check'];
	if (config.model) args.push('--model', config.model);
	// A -c value is TOML: the level goes in quotes.
	if (config.effort) args.push('-c', `model_reasoning_effort="${config.effort}"`);
	args.push('-');
	return { args, files: [], env: { ...AGENT_ENV, CODEX_HOME: home }, input: prompt };
}

type Line = Record<string, any>;
const jsonLines = (stdout: string): Line[] =>
	stdout.split('\n').flatMap((line) => {
		try {
			const value = JSON.parse(line);
			return typeof value === 'object' && value !== null ? [value] : [];
		} catch {
			return [];
		}
	});

// One call becomes an assistant row with the tool_use block and a user row with its tool_result.
function call(rows: unknown[], at: () => string, id: string, name: string, input: Record<string, unknown>, failed: boolean, output: string) {
	const t = at();
	rows.push({ type: 'assistant', timestamp: t, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
	rows.push({ type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content: output.slice(-2000) }] } });
}

function clock(start: number) {
	let tick = 0;
	return (ms?: number) => new Date(ms ?? start + 100 * tick++).toISOString();
}

export function codexOutcome(stdout: string, { model, prompt, start, price }: { model?: string; prompt: string; start: number; price?: Rate }): Outcome {
	const at = clock(start);
	const name = model ?? NO_MODEL.codex;
	const rows: unknown[] = [{ type: 'user', timestamp: at(), message: { role: 'user', content: prompt } }];
	let costUsd: number | null = null;
	let failure: string | undefined;
	let completed = false;
	let request = 0;
	for (const event of jsonLines(stdout)) {
		const item = event.item ?? {};
		if (event.type === 'item.completed' && item.type === 'command_execution') {
			call(rows, at, String(item.id), 'Bash', { command: unwrapShell(String(item.command ?? '')) }, item.exit_code !== 0, String(item.aggregated_output ?? ''));
		} else if (event.type === 'item.completed' && item.type === 'file_change') {
			for (const [index, change] of (Array.isArray(item.changes) ? item.changes : []).entries()) {
				call(rows, at, `${item.id}-${index}`, change.kind === 'add' ? 'Write' : 'Edit', { file_path: String(change.path ?? '') }, item.status === 'failed', '');
			}
		} else if (event.type === 'item.completed' && item.type === 'agent_message') {
			rows.push({ type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text: String(item.text ?? '') }] } });
		} else if (event.type === 'turn.completed') {
			completed = true;
			const usage = event.usage ?? {};
			const cached = Number(usage.cached_input_tokens ?? 0);
			const tokens = { input_tokens: Math.max(0, Number(usage.input_tokens ?? 0) - cached), cache_read_input_tokens: cached, output_tokens: Number(usage.output_tokens ?? 0) };
			rows.push({ type: 'assistant', timestamp: at(), message: { id: `codex-turn-${++request}`, role: 'assistant', model: name, usage: tokens, content: [] } });
			const rates = price ? { [modelKey(name)]: price } : {};
			const cost = costOf(name, { fresh: tokens.input_tokens, cw5m: 0, cw1h: 0, cr: cached, out: tokens.output_tokens }, rates);
			if (cost !== null) costUsd = (costUsd ?? 0) + cost;
		} else if (event.type === 'turn.failed' || event.type === 'error') {
			failure = String(event.error?.message ?? event.message ?? event.type);
		}
	}
	const note = failure ?? (completed ? undefined : 'codex printed no turn.completed event');
	const unpriced = completed && costUsd === null ? `no price for model ${name}: set price in the config` : undefined;
	return { costUsd, isError: Boolean(failure) || !completed, budget: false, entries: rows, note: [note, unpriced].filter(Boolean).join('; ') || undefined };
}

// ---------- opencode ----------

// opencode has no sandbox. It works in $PWD, not in the cwd of its process: without `--dir`, an inherited PWD sends it
// into the source repository. The empty XDG_CONFIG_HOME keeps the user config (MCP servers, plugins) out, and
// OPENCODE_DISABLE_CLAUDE_CODE keeps out ~/.claude/CLAUDE.md and the Claude Code skills, which opencode reads by default.
// In a container, the home is empty already: no XDG_CONFIG_HOME (`configHome` undefined).
// A run cannot answer a form. opencode 2 opens one before its first web search, and the run then stops with an error.
// The inline config denies the web search tool: opencode 2 does not offer it. opencode 1 gets no inline config.
export const OPENCODE_CONFIG = JSON.stringify({ permission: { websearch: 'deny' } });
// The major version in the output of `opencode --version` ("1.19.6", "opencode v2.3.2"). 1 when it cannot be read.
export function opencodeMajor(version: string | undefined) {
	const match = /(\d+)\.\d+/.exec(version ?? '');
	return match ? Number(match[1]) : 1;
}

// opencode 1 works in the folder of --dir, and --pure loads no external plugin. opencode 2 has neither option: it works
// in its cwd (the runner sets it, and PWD, to the clone), and the private config folder holds no plugin. Without
// --standalone, opencode 2 sends the run to a shared background service that another config folder may have started.
export function opencodeInvocation(config: Config, configHome: string | undefined, prompt: string, dir: string, version?: string): Invocation {
	const two = opencodeMajor(version) >= 2;
	const args = two ? ['--standalone', 'run', '--format', 'json', '--auto'] : ['run', '--format', 'json', '--auto', '--pure', '--dir', dir];
	if (config.model) args.push('--model', config.model);
	args.push('--', prompt);
	return { args, files: [], env: { ...AGENT_ENV, ...(configHome ? { XDG_CONFIG_HOME: configHome } : {}), OPENCODE_DISABLE_CLAUDE_CODE: '1', ...(two ? { OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG } : {}) }, input: '' };
}

export function opencodeConfigHome() {
	const home = privateDir('eval-runner-opencode-');
	mkdirSync(join(home, 'opencode'));
	return home;
}

export function opencodeOutcome(stdout: string, { model, prompt, start }: { model?: string; prompt: string; start: number }): Outcome {
	const at = clock(start);
	const name = model ?? NO_MODEL.opencode;
	const rows: unknown[] = [{ type: 'user', timestamp: at(), message: { role: 'user', content: prompt } }];
	let costUsd: number | null = null;
	let billed = 0;
	let failure: string | undefined;
	let finished = false;
	for (const event of jsonLines(stdout)) {
		const part = event.part ?? {};
		const t = () => at(typeof event.timestamp === 'number' ? event.timestamp : undefined);
		if (event.type === 'tool_use') {
			const state = part.state ?? {};
			const input = { ...(state.input ?? {}) };
			// opencode 1 names the file `filePath`, opencode 2 names it `path`.
			const file = input.filePath ?? input.path;
			if (typeof file === 'string') input.file_path = file;
			const tool = String(part.tool ?? 'unknown');
			const exit = state.metadata?.exit;
			const failed = state.status === 'error' || (typeof exit === 'number' && exit !== 0);
			call(rows, t, String(part.callID ?? part.id), OPENCODE_TOOLS[tool] ?? tool, input, failed, String(state.output ?? state.error ?? ''));
		} else if (event.type === 'text') {
			rows.push({ type: 'assistant', timestamp: t(), message: { role: 'assistant', content: [{ type: 'text', text: String(part.text ?? '') }] } });
		} else if (event.type === 'step_finish') {
			const tokens = part.tokens ?? {};
			const usage = { input_tokens: Number(tokens.input ?? 0), cache_read_input_tokens: Number(tokens.cache?.read ?? 0), cache_creation_input_tokens: Number(tokens.cache?.write ?? 0), output_tokens: Number(tokens.output ?? 0) + Number(tokens.reasoning ?? 0) };
			rows.push({ type: 'assistant', timestamp: t(), message: { id: String(part.id), role: 'assistant', model: name, usage, content: [] } });
			billed += usage.input_tokens + usage.output_tokens;
			if (typeof part.cost === 'number' && Number.isFinite(part.cost)) costUsd = (costUsd ?? 0) + part.cost;
			if (part.reason === 'stop') finished = true;
		} else if (event.type === 'error') {
			failure = String(event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? 'error');
		}
	}
	// opencode 2 reports a cost of 0 for an opencode-go model, though the steps bill tokens: the cost is unknown, not 0.
	const unpriced = costUsd === 0 && billed > 0;
	const note = failure ?? (finished ? (unpriced ? 'opencode reported a cost of 0 for billed tokens: the cost is unknown' : undefined) : 'opencode never finished a step with reason stop');
	return { costUsd: unpriced ? null : costUsd, isError: Boolean(failure) || !finished, budget: false, entries: rows, note };
}

// ---------- Grok ----------

// Grok reads the Claude Code, Cursor, Codex and ~/.agents folders of the home: CLAUDE.md, skills, plugins with their
// hooks, MCP servers. Its compat switches do not keep them all out (`grok inspect`, Grok 1.0.88). So the agent gets a
// new HOME, with GROK_HOME in it. The home holds a copy of the login and of the built-in skills, and a policy file.
// The real home of Grok is `$GROK_HOME`, else `~/.grok`.
export function grokHome(source = process.env.GROK_HOME || join(homedir(), '.grok')) {
	const home = privateDir('eval-runner-grok-');
	const grok = join(home, '.grok');
	mkdirSync(grok, { mode: 0o700 });
	if (existsSync(join(source, 'auth.json'))) {
		copyFileSync(join(source, 'auth.json'), join(grok, 'auth.json'));
		grokLogins.set(home, { source: join(source, 'auth.json'), sha: readSha(join(grok, 'auth.json')) });
	}
	if (existsSync(join(source, 'bundled'))) cpSync(join(source, 'bundled'), join(grok, 'bundled'), { recursive: true, verbatimSymlinks: true });
	// The runner trusts the clone (GROK_FOLDER_TRUST=0). Claude Code in print mode starts no MCP server of a project that
	// nobody approved: this policy keeps the MCP servers of the clone (.mcp.json, .grok, .cursor) off for Grok too.
	writeFileSync(join(grok, 'requirements.toml'), 'allow_managed_mcp_servers_only = true\n');
	return home;
}

// Grok refreshes its login in the copy, and a refresh can replace the refresh token: the login of the user then stops
// working. After the run, the copy goes back to the user, unless the user login changed during the run (a `grok
// login`, or another run that copied its login back first). The agent can write the copy, so the runner checks it
// first: one regular file, the same accounts and fields, and only the token fields changed. Else the copy stays out.
const grokLogins = new Map<string, { source: string; sha: string }>();
const GROK_TOKEN_FIELDS = new Set(['key', 'refresh_token', 'expires_at']);
const MAX_LOGIN_BYTES = 64 * 1024;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const readSha = (path: string) => sha256(readFileSync(path));

// The bytes of a login file, or undefined when the path is not one regular file of a sane size.
function loginBytes(path: string): Buffer | undefined {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_LOGIN_BYTES) return undefined;
	return readFileSync(path);
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// True when `next` holds the same accounts as `previous`, with the same fields, and only the token fields changed.
function sameAccounts(previous: Buffer, next: Buffer): boolean {
	let before: unknown;
	let after: unknown;
	try {
		[before, after] = [JSON.parse(previous.toString('utf8')), JSON.parse(next.toString('utf8'))];
	} catch {
		return false;
	}
	if (!record(before) || !record(after)) return false;
	const accounts = Object.keys(before).sort();
	if (accounts.join('\n') !== Object.keys(after).sort().join('\n')) return false;
	return accounts.every((account) => {
		const [old, now] = [before[account], after[account]];
		if (!record(old) || !record(now)) return false;
		const fields = Object.keys(old).sort();
		if (fields.join('\n') !== Object.keys(now).sort().join('\n')) return false;
		return fields.every((field) => (GROK_TOKEN_FIELDS.has(field) ? typeof now[field] === typeof old[field] : JSON.stringify(now[field]) === JSON.stringify(old[field])));
	});
}

export function grokLoginBack(home: string): 'back' | 'same' | 'changed' | 'refused' | undefined {
	const login = grokLogins.get(home);
	grokLogins.delete(home);
	const copy = join(home, '.grok', 'auth.json');
	if (!login || !lstatSync(copy, { throwIfNoEntry: false })) return undefined;
	const next = loginBytes(copy);
	if (!next) return 'refused';
	if (sha256(next) === login.sha) return 'same';
	const original = loginBytes(login.source);
	if (!original || sha256(original) !== login.sha) return 'changed';
	if (!sameAccounts(original, next)) return 'refused';
	// A new file and a rename in the same folder: Grok never reads a half-written login.
	const temp = `${login.source}.eval-runner-${process.pid}`;
	writeFileSync(temp, next, { mode: lstatSync(login.source).mode & 0o777, flag: 'wx' });
	renameSync(temp, login.source);
	return 'back';
}

// The clone is a folder that Grok does not trust: it would leave out the AGENTS.md, CLAUDE.md, skills and hooks of the
// project. GROK_FOLDER_TRUST=0 reads them, as Claude Code reads its own. The home is new, so no file of the user comes in.
// `workspace`: the agent writes only in the clone, its Grok home and the temp folders. Headless Grok cannot ask for
// an approval, so it refuses a tool call that needs one: --always-approve. The prompt goes in a file of the home, out
// of the clone: a prompt that starts with a dash is no option then. `-s` names the session, so the runner finds it.
export function grokInvocation(config: Config, home: string, prompt: string, dir: string, sessionId: string): Invocation {
	const promptFile = join(home, 'prompt.md');
	const args = ['--prompt-file', promptFile, '--output-format', 'streaming-json', '--cwd', dir, '--always-approve', '--sandbox', 'workspace', '--no-auto-update', '-s', sessionId];
	if (config.model) args.push('--model', config.model);
	if (config.effort) args.push('--effort', config.effort);
	return { args, files: [{ path: promptFile, content: prompt }], env: { ...AGENT_ENV, HOME: home, GROK_HOME: join(home, '.grok'), GROK_FOLDER_TRUST: '0' }, input: '' };
}

// The rows come from the session that Grok writes in its home (`updates.jsonl`): they have the time of each row. The
// stream gives the outcome: `end`, or `error`. Grok exits with 0 after a refused tool call, so the exit code is no proof.
// A stop reason other than end_turn is no success. The cost is known only when Grok reports a complete one.
// The file of the session in the home: the runner names the session with `-s`. An `error` line and a timeout give
// no session id, so the id of the runner comes first.
export function grokSessionFile(home: string, sessionId: string | undefined): string | undefined {
	const sessions = join(home, '.grok', 'sessions');
	if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId) || !existsSync(sessions)) return undefined;
	for (const folder of readdirSync(sessions)) {
		const path = join(sessions, folder, sessionId, 'updates.jsonl');
		if (existsSync(path)) return path;
	}
	return undefined;
}

export function grokOutcome(stdout: string, { model, prompt, start, home, sessionId }: { model?: string; prompt: string; start: number; home: string; sessionId?: string }): Outcome {
	const lines = jsonLines(stdout);
	const end = lines.findLast((line) => line.type === 'end');
	const error = lines.findLast((line) => line.type === 'error');
	const id = sessionId ?? (typeof end?.sessionId === 'string' ? end.sessionId : undefined);
	let rows: unknown[] | undefined;
	let note: string | undefined;
	const path = grokSessionFile(home, id);
	if (path) {
		try {
			const read = readGrok(path, id!, typeof end?.cwd === 'string' ? end.cwd : '');
			rows = read.rows;
			if (read.unknown.length) note = `the session does not say all its ${read.unknown.join(' and ')}`;
		} catch (cause) {
			note = (cause as Error).message;
		}
	}
	if (!rows) {
		const at = clock(start);
		rows = [{ type: 'user', timestamp: at(), message: { role: 'user', content: prompt } }];
		note ??= 'grok wrote no session: the run has no steps';
	}
	const name = model ?? NO_MODEL.grok;
	// The rows name the model that Grok reports. A config without a model keeps the name of the config.
	for (const row of rows as Line[]) if (row.message?.model === 'grok-default') row.message.model = name;
	const partial = end?.cost_is_partial === true || end?.usage_is_incomplete === true;
	const costUsd = !partial && typeof end?.total_cost_usd === 'number' && Number.isFinite(end.total_cost_usd) ? end.total_cost_usd : null;
	const stop = typeof end?.stopReason === 'string' ? end.stopReason : undefined;
	const failure = error ? String(error.message ?? 'error') : !end ? 'grok printed no end event' : end.error ? String(end.error) : stop !== 'end_turn' ? `grok stopped with ${stop ?? 'no stop reason'}` : undefined;
	const unpriced = !failure && costUsd === null ? 'grok reported no complete cost: the cost is unknown' : undefined;
	return { costUsd, isError: Boolean(failure), budget: false, entries: rows, note: [failure, note, unpriced].filter(Boolean).join('; ') || undefined };
}
