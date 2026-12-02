// The sessions of Grok, in `~/.grok/sessions/<working directory, URL-encoded>/<id>/` (or `$GROK_HOME/sessions`). The
// reader reads `updates.jsonl` only: it holds the prompts, the tool calls and their results, and the usage of each turn,
// with a time on each row. Experimental: checked on 7 sessions of Grok 1.0.88.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { projectOf } from './codex.ts';
import type { Reader, Unknown } from './reader.ts';

export const grokSessions = () => join(process.env.GROK_HOME || join(homedir(), '.grok'), 'sessions');

// The tools of Grok, under the names the tracer knows. Grok names a tool in `_meta['x.ai/tool'].name`, `tool_name`,
// or by the variant of its input.
export const GROK_TOOLS: Record<string, string> = { run_terminal_command: 'Bash', write: 'Write', search_replace: 'Edit', read_file: 'Read', grep: 'Grep', list_dir: 'LS', todo_write: 'TodoWrite', spawn_subagent: 'Task' };
const VARIANTS: Record<string, string> = { Bash: 'run_terminal_command', ReadFile: 'read_file', Grep: 'grep', ListDir: 'list_dir', WebSearch: 'WebSearch', XSearch: 'XSearch' };
const KNOWN = new Set(['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'turn_completed', 'hook_execution', 'current_mode_update', 'plan']);
// One dollar is 10^10 ticks (docs.x.ai, cost tracking).
const TICKS_PER_USD = 1e10;

type Row = Record<string, any>;
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const object = (value: unknown): Row => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : {});
const plain = (id: string) => /^[A-Za-z0-9_-]+$/.test(id);

function lines(path: string): { rows: Row[]; bad: number } {
	const rows: Row[] = [];
	let bad = 0;
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line);
			if (typeof value === 'object' && value !== null) rows.push(value);
			else bad++;
		} catch {
			// The last line of a session that Grok still writes.
			bad++;
		}
	}
	return { rows, bad };
}

type Call = { first: number; last: number; name: string; input: Row; status: string; output: string; exit?: number };

export function readGrok(path: string, sessionId: string, cwd: string): { rows: unknown[]; unknown: Unknown[]; problems: string[] } {
	const { rows: all, bad } = lines(path);
	const updates = all.map((row) => ({ meta: object(row.params?._meta), update: object(row.params?.update), timestamp: row.timestamp }));
	const strange = new Map<string, number>();
	if (bad) strange.set('unreadable line', bad);
	const timeOf = (index: number) => {
		const { meta, timestamp } = updates[index];
		const ms = count(meta.agentTimestampMs) || count(timestamp) * 1000;
		return ms > 0 ? new Date(ms).toISOString() : undefined;
	};

	// A call is spread over several rows: its name, its input and its result can each come in a later row.
	const calls = new Map<string, Call>();
	updates.forEach(({ update }, index) => {
		if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
		const id = text(update.toolCallId);
		if (!id) return;
		const call = calls.get(id) ?? { first: index, last: index, name: '', input: {}, status: '', output: '' };
		const tool = object(update._meta?.['x.ai/tool']);
		const raw = object(update.rawInput);
		call.name = text(tool.name) || text(update.tool_name) || VARIANTS[text(raw.variant)] || call.name;
		if (Object.keys(raw).length) call.input = { ...call.input, ...raw };
		const status = text(update.status);
		if (status) call.status = status;
		if (status === 'completed' || status === 'failed') call.last = index;
		const content = Array.isArray(update.content) ? update.content.map((block: Row) => text(block?.content?.text) || text(block?.text)).filter(Boolean).join('\n') : '';
		if (content) call.output = content;
		const exit = update.rawOutput?.exit_code;
		if (typeof exit === 'number') call.exit = exit;
		calls.set(id, call);
	});

	const rows: unknown[] = [];
	const base = { sessionId, cwd };
	const user = (timestamp: string, content: unknown) => rows.push({ ...base, type: 'user', timestamp, message: { role: 'user', content } });
	let prompts = 0;
	let turns = 0;
	let incomplete = false;
	let model = 'grok-default';
	updates.forEach(({ update }, index) => {
		const kind = text(update.sessionUpdate);
		if (!KNOWN.has(kind)) strange.set(kind || 'none', (strange.get(kind || 'none') ?? 0) + 1);
		const timestamp = timeOf(index);
		if (!timestamp) return;
		if (text(update._meta?.modelId)) model = update._meta.modelId;
		if (kind === 'user_message_chunk') {
			prompts++;
			user(timestamp, text(update.content?.text));
		}
		if (kind === 'tool_call' || kind === 'tool_call_update') {
			const id = text(update.toolCallId);
			const call = calls.get(id);
			if (!call) return;
			const callId = `${sessionId}/${id}`;
			if (call.first === index) {
				const input = { ...call.input };
				const file = input.target_file ?? input.path ?? input.file_path;
				if (typeof file === 'string') input.file_path = file;
				rows.push({ ...base, type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: GROK_TOOLS[call.name] ?? (call.name || 'unknown'), input }] } });
			}
			if (call.last === index && (call.status === 'completed' || call.status === 'failed')) {
				// Only a shell command fails by its exit code: a grep with no match exits with 1.
				const exit = call.name === 'run_terminal_command' && call.exit !== undefined && call.exit !== 0 ? call.exit : undefined;
				// The same first line as Claude Code for an exit code: the waste finder reads it.
				user(timestamp, [{ type: 'tool_result', tool_use_id: callId, is_error: call.status === 'failed' || exit !== undefined, content: exit !== undefined ? `Exit code ${exit}\n${call.output}` : call.output }]);
			}
		}
		if (kind === 'turn_completed') {
			turns++;
			const usage = object(update.usage);
			if (usage.usageIsIncomplete === true) incomplete = true;
			const [input, read, write, output] = [count(usage.inputTokens), count(usage.cachedReadTokens), count(usage.cacheCreationTokens), count(usage.outputTokens)];
			// `inputTokens` holds the cache reads and writes, and `outputTokens` holds the reasoning tokens.
			const tokens = { input_tokens: Math.max(0, input - read - write), cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output };
			const ticks = count(usage.costUsdTicks);
			const cost = ticks > 0 && usage.costIsPartial !== true && usage.usageIsIncomplete !== true ? { reportedCostUsd: ticks / TICKS_PER_USD } : {};
			const used = Object.keys(object(usage.modelUsage));
			if (Object.values(tokens).some((value) => value > 0)) {
				rows.push({ ...base, type: 'assistant', timestamp, message: { id: `grok/${sessionId}/${turns}`, role: 'assistant', model: used.length === 1 ? used[0] : model, usage: tokens, content: [], ...cost } });
			}
			if (update.stop_reason === 'cancelled') user(timestamp, [{ type: 'text', text: '[Request interrupted by user]' }]);
		}
	});

	const strangeRows = [...strange.values()].reduce((sum, n) => sum + n, 0);
	if (strangeRows * 2 > all.length + bad && all.length + bad > 0) throw new Error('grok: more than half of the rows are unknown');
	// A prompt with no completed turn: Grok still works on it, or it stopped before it wrote the usage.
	const unknown: Unknown[] = prompts > turns || incomplete ? ['requests'] : [];
	return { rows, unknown, problems: [...strange].map(([kind, n]) => `grok: ${n} rows of the unknown kind ${kind}`) };
}

export function grokReader(root = grokSessions()): Reader {
	return {
		agent: 'grok',
		*list({ projects, sinceMs, onProblem }) {
			if (!existsSync(root)) return;
			for (const folder of readdirSync(root, { withFileTypes: true })) {
				if (!folder.isDirectory()) continue;
				let cwd: string;
				try {
					cwd = decodeURIComponent(folder.name);
				} catch {
					onProblem?.('grok: a session folder has a name that is not a working directory');
					continue;
				}
				const project = projectOf(cwd);
				if (!projects.test(project)) continue;
				for (const session of readdirSync(join(root, folder.name), { withFileTypes: true })) {
					if (!session.isDirectory()) continue;
					const path = join(root, folder.name, session.name, 'updates.jsonl');
					const stat = statSync(path, { throwIfNoEntry: false });
					if (!stat || (sinceMs !== undefined && stat.mtimeMs < sinceMs)) continue;
					// The id becomes a file name.
					if (!plain(session.name)) {
						onProblem?.('grok: the id of a session is not a plain name');
						continue;
					}
					yield { id: `grok:${session.name}`, project, path };
				}
			}
		},
		read({ id, path }) {
			const sessionId = id.slice('grok:'.length);
			// `list` checked that the folder name decodes.
			const cwd = decodeURIComponent(basename(dirname(dirname(path))));
			const read = readGrok(path, sessionId, cwd);
			// No subagent was met in a sample: their work does not show.
			if (existsSync(join(path, '..', 'subagents'))) {
				return { rows: read.rows, subagents: {}, unknown: [...new Set<Unknown>([...read.unknown, 'commands', 'requests'])].sort(), problems: [...read.problems, 'grok: the subagents of a session are not read'] };
			}
			return { rows: read.rows, subagents: {}, unknown: read.unknown, problems: read.problems };
		}
	};
}
