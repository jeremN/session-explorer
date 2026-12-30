// The sessions of Codex: <root>/YYYY/MM/DD/rollout-*.jsonl. A subagent has a file of its own, anywhere in the tree.
// The format changed often (read: 0.138 to 0.170). Two eras: a file holds `item_completed` rows, or the older
// `*_end` events and the raw calls of the model. Nothing else under the Codex home is read: it holds the login.
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { readLines } from './claude.ts';
import { families } from './family.ts';
import type { AgentMeta, Reader, SessionRef, Unknown } from './reader.ts';
import { count, text } from '../core/guards.ts';
import type { Line } from '../core/guards.ts';

export const codexSessions = () => join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');

// The rule that Claude Code uses for its folder names.
export const projectOf = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

// Codex runs each command as `/bin/zsh -lc '<command>'`.
export function unwrapShell(command: string) {
	const match = /^\S*\b(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/.exec(command);
	if (!match) return command;
	return match[1] === "'" ? match[2].replace(/'\\''/g, "'") : match[2].replace(/\\(["\\$`])/g, '$1');
}

// The kinds of rows that the reader knows, used or not. Another kind is a problem to report.
const ROWS = new Set(['session_meta', 'turn_context', 'token_usage_record', 'world_state', 'compacted', 'inter_agent_communication_metadata']);
const EVENTS = new Set(['token_count', 'user_message', 'agent_message', 'task_started', 'task_complete', 'turn_aborted', 'patch_apply_end', 'mcp_tool_call_end', 'web_search_end', 'exec_command_end', 'image_generation_end', 'context_compacted', 'thread_settings_applied', 'sub_agent_activity', 'entered_review_mode', 'exited_review_mode']);
const RESPONSES = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'web_search_call', 'agent_message', 'additional_tools', 'tool_search_call', 'tool_search_output']);
const TOOL_ITEMS = new Set(['CommandExecution', 'FileChange', 'McpToolCall', 'Extension', 'ImageView', 'CollabAgentToolCall', 'SubAgentActivity']);
const ITEMS = new Set([...TOOL_ITEMS, 'Reasoning', 'AgentMessage', 'UserMessage', 'ContextCompaction', 'EnteredReviewMode', 'ExitedReviewMode']);

function kindOf(row: Line): { kind: string; known: boolean } {
	const { type, payload } = row;
	if (type === 'response_item') return { kind: `response_item:${payload?.type}`, known: RESPONSES.has(payload?.type) };
	if (type !== 'event_msg') return { kind: String(type), known: ROWS.has(type) };
	if (payload?.type !== 'item_completed') return { kind: `event_msg:${payload?.type}`, known: EVENTS.has(payload?.type) };
	return { kind: `item:${payload.item?.type}`, known: ITEMS.has(payload.item?.type) };
}

// The first line of a file: it can be long, since it holds the base instructions.
function firstRow(path: string): Line | undefined {
	const file = openSync(path, 'r');
	try {
		const parts: Buffer[] = [];
		const chunk = Buffer.alloc(64 * 1024);
		for (let size = 0; size < 8 * 1024 * 1024; ) {
			const read = readSync(file, chunk, 0, chunk.length, null);
			const end = chunk.subarray(0, read).indexOf(10);
			parts.push(Buffer.from(chunk.subarray(0, end === -1 ? read : end)));
			size += read;
			if (end !== -1 || read === 0) break;
		}
		return JSON.parse(Buffer.concat(parts).toString('utf8'));
	} catch {
		return undefined;
	} finally {
		closeSync(file);
	}
}

function rollouts(root: string): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() || (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)))
			.flatMap((entry) => (entry.isDirectory() ? rollouts(join(root, entry.name)) : [join(root, entry.name)]));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

// The name of a subagent: its role, else the kind of its source.
function metaOf(meta: Line): AgentMeta {
	const source = meta.source?.subagent;
	const kind = typeof source === 'string' ? source : text(source?.other);
	const description = text(meta.agent_nickname) || text(meta.agent_path);
	return { agentType: text(meta.agent_role) || kind || 'subagent', ...(description ? { description } : {}) };
}

// The call that started a subagent: the `Agent` call of its parent that has its path. Two calls with the same path
// name no call. The caller does the same check on the subagents: two of them with one path get no call.
function launchOf(rows: unknown[], path: string): { toolUseId?: string } {
	if (!path) return {};
	const ids = (rows as Line[])
		.flatMap((row): Line[] => (Array.isArray(row.message?.content) ? row.message.content : []))
		.filter((block) => block?.type === 'tool_use' && block.name === 'Agent' && block.input?.description === path)
		.map((block) => text(block.id));
	return ids.length === 1 ? { toolUseId: ids[0] } : {};
}

type Usage = { input: number; cached: number; written: number; output: number };
const usageOf = (usage: Line | undefined): Usage => ({ input: count(usage?.input_tokens), cached: count(usage?.cached_input_tokens), written: count(usage?.cache_write_input_tokens), output: count(usage?.output_tokens) });
// The cached and the written tokens are a part of the input tokens.
const inClaude = ({ input, cached, written, output }: Usage) => ({ input_tokens: Math.max(0, input - cached - written), cache_read_input_tokens: cached, cache_creation_input_tokens: written, output_tokens: output });

// The rows of one file. `agentId` is empty for the main agent.
export function convert(entries: unknown[], agentId: string): { rows: unknown[]; unknown: Unknown[]; problems: string[] } {
	const all = (entries as Line[]).filter((entry) => typeof entry === 'object' && entry !== null && typeof entry.payload === 'object' && entry.payload !== null);
	const meta: Line = all.find((row) => row.type === 'session_meta')?.payload ?? {};
	const version = text(meta.cli_version) || 'unknown version';
	const strange = new Map<string, number>();
	for (const row of all) {
		const { kind, known } = kindOf(row);
		if (!known) strange.set(kind, (strange.get(kind) ?? 0) + 1);
	}
	const strangeRows = [...strange.values()].reduce((total, n) => total + n, 0);
	const problems = [...strange].map(([kind, n]) => `codex ${version}: ${n} rows of the unknown kind ${kind}`);
	if (strangeRows * 2 > all.length) throw new Error(`codex ${version}: more than half of the rows are unknown`);

	// A fork starts with a copy of the history of its parent.
	const historyEnd = meta.subagent_history_start_ordinal;
	const own = all.filter((row) => !(typeof historyEnd === 'number' && typeof row.ordinal === 'number' && row.ordinal < historyEnd));
	const isItem = (row: Line, type?: string) => row.payload.type === 'item_completed' && (type === undefined ? TOOL_ITEMS.has(row.payload.item?.type) : row.payload.item?.type === type);
	const has = (test: (row: Line) => boolean) => own.some(test);
	const records = has((row) => row.type === 'token_usage_record');
	// Before the ordinal existed, nothing tells the copy from the work of the fork.
	if (meta.forked_from_id && typeof historyEnd !== 'number' && !records) return { rows: [], unknown: ['requests', 'commands'], problems };

	const commandItems = has((row) => isItem(row, 'CommandExecution'));
	const userItems = has((row) => isItem(row, 'UserMessage'));
	const activity = has((row) => isItem(row, 'SubAgentActivity'));
	const unknown = new Set<Unknown>();
	// From 0.146, the `exec` tool takes code: without the items, its commands do not show.
	if (has((row) => row.payload.type === 'custom_tool_call' && row.payload.name === 'exec') && !has((row) => isItem(row))) unknown.add('commands');
	// A patch in the code of `exec` with no change of a file in the whole session: the edits do not show, or they failed.
	if (has((row) => row.payload.type === 'custom_tool_call' && text(row.payload.input).includes('apply_patch(')) && !has((row) => isItem(row, 'FileChange') || row.payload.type === 'patch_apply_end')) unknown.add('commands');

	const rows: unknown[] = [];
	let cwd = text(meta.cwd);
	let model = 'codex-default';
	const base = () => ({ sessionId: text(meta.id), cwd, ...(text(meta.git?.branch) ? { gitBranch: meta.git.branch } : {}), ...(agentId ? { agentId, isSidechain: true } : {}) });
	const user = (timestamp: string, content: unknown) => rows.push({ ...base(), type: 'user', timestamp, message: { role: 'user', content } });
	// An item id can be the same in two files, and the rows of a session and of its subagents join.
	const thread = agentId || text(meta.id);
	const use = (timestamp: string, id: string, name: string, input: Line, at: Line = base()) => rows.push({ ...at, type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', id: `${thread}/${id}`, name, input }] } });
	const result = (timestamp: string, id: string, failed: boolean, content: string) => user(timestamp, [{ type: 'tool_result', tool_use_id: `${thread}/${id}`, is_error: failed, content }]);
	let requests = 0;
	const request = (timestamp: string, id: string, usage: Usage) => {
		requests++;
		rows.push({ ...base(), type: 'assistant', timestamp, message: { id, role: 'assistant', model, usage: inClaude(usage), content: [] } });
	};
	// `changes`: the path of each file, and what happened to it.
	const edits = (timestamp: string, id: string, changes: unknown, failed: boolean, output: string) => {
		for (const [index, [path, change]] of Object.entries((changes ?? {}) as Record<string, Line>).entries()) {
			const call = `${id}-${index}`;
			use(timestamp, call, change?.type === 'add' ? 'Write' : 'Edit', { file_path: isAbsolute(path) ? path : join(cwd, path) });
			result(timestamp, call, failed, failed ? output : '');
		}
	};

	const seen = new Set<string>();
	const commands = new Set<string>();
	let total: Usage = usageOf(undefined);
	let turns = 0;
	for (const [index, row] of own.entries()) {
		const { type, payload } = row;
		const t = text(row.timestamp);
		if (!t) continue;
		const fallback = `row-${index}`;
		if (type === 'turn_context') {
			cwd = text(payload.cwd) || cwd;
			model = text(payload.model) || model;
		} else if (type === 'token_usage_record') {
			const id = text(payload.response_id) || `${thread}/${fallback}`;
			if (!seen.has(id)) request(t, id, usageOf(payload.usage));
			seen.add(id);
		} else if (type === 'event_msg' && payload.type === 'token_count' && payload.info && !records) {
			const now = usageOf(payload.info.total_token_usage);
			const back = now.input < total.input || now.output < total.output || now.cached < total.cached;
			const step: Usage = back ? usageOf(payload.info.last_token_usage) : { input: now.input - total.input, cached: now.cached - total.cached, written: now.written - total.written, output: now.output - total.output };
			total = now;
			if (step.input + step.output > 0) request(t, `${thread}/${fallback}`, step);
		} else if (type === 'event_msg' && payload.type === 'user_message' && !userItems) {
			user(t, text(payload.message));
		} else if (type === 'event_msg' && payload.type === 'turn_aborted') {
			user(t, [{ type: 'text', text: '[Request interrupted by user]' }]);
		} else if (type === 'event_msg' && payload.type === 'task_complete') {
			turns++;
		} else if (type === 'event_msg' && payload.type === 'patch_apply_end') {
			edits(t, text(payload.call_id) || fallback, payload.changes, payload.success === false, text(payload.stderr));
		} else if (type === 'event_msg' && payload.type === 'mcp_tool_call_end') {
			const id = text(payload.call_id) || fallback;
			use(t, id, `mcp__${text(payload.invocation?.server)}__${text(payload.invocation?.tool)}`, payload.invocation?.arguments ?? {});
			result(t, id, !(payload.result && 'Ok' in payload.result), '');
		} else if (type === 'event_msg' && payload.type === 'web_search_end') {
			use(t, text(payload.call_id) || fallback, 'WebSearch', { query: text(payload.query) });
		} else if (isItem(row) || isItem(row, 'UserMessage')) {
			const item: Line = payload.item;
			const id = text(item.id) || fallback;
			if (item.type === 'UserMessage') {
				user(t, (Array.isArray(item.content) ? item.content : []).map((block: Line) => text(block?.text)).join('\n'));
			} else if (item.type === 'CommandExecution') {
				const parts: string[] = (Array.isArray(item.command) ? item.command : [item.command]).map(text);
				const command = parts.length === 3 && /^-l?c$/.test(parts[1]) ? parts[2] : unwrapShell(parts.join(' '));
				use(t, id, 'Bash', { command }, { ...base(), cwd: text(item.cwd) || cwd });
				const failed = item.status !== 'completed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
				const output = text(item.aggregated_output) || text(item.formatted_output);
				// The same first line as Claude Code: the waste finder reads it.
				result(t, id, failed, failed && typeof item.exit_code === 'number' ? `Exit code ${item.exit_code}\n${output}` : output);
			} else if (item.type === 'FileChange') {
				edits(t, id, item.changes, item.status !== 'completed', text(item.stderr));
			} else if (item.type === 'McpToolCall') {
				use(t, id, `mcp__${text(item.server)}__${text(item.tool)}`, item.arguments ?? {});
				result(t, id, item.status !== 'completed', text(item.error?.message));
			} else if (item.type === 'Extension') {
				const name = item.kind === 'web.search' ? 'WebSearch' : text(item.kind) || 'Extension';
				use(t, id, name, name === 'WebSearch' ? { query: text(item.query) } : {});
			} else if (item.type === 'ImageView') {
				use(t, id, 'Read', { file_path: text(item.path) });
			} else if (item.type === 'SubAgentActivity' && item.kind === 'started') {
				use(t, id, 'Agent', { subagent_type: 'subagent', description: text(item.agent_path) });
			}
		} else if (type === 'response_item' && payload.type === 'function_call') {
			const id = text(payload.call_id) || fallback;
			let args: Line = {};
			try {
				args = JSON.parse(text(payload.arguments)) ?? {};
			} catch {
				// A cut call has no readable arguments.
			}
			if (payload.name === 'exec_command' && !commandItems) {
				commands.add(id);
				use(t, id, 'Bash', { command: text(args.cmd) });
			} else if (payload.name === 'spawn_agent' && !activity) {
				use(t, id, 'Agent', { subagent_type: text(args.agent_type) || 'subagent' });
			}
		} else if (type === 'response_item' && payload.type === 'function_call_output' && commands.has(payload.call_id)) {
			const output = text(payload.output);
			const exit = /^Process exited with code (-?\d+)$/m.exec(output.slice(0, 400));
			// A command that goes on in the background has no result here.
			if (exit) result(t, payload.call_id, exit[1] !== '0', exit[1] === '0' ? output : `Exit code ${exit[1]}\n${output}`);
			else if (!/^Process running with session ID/m.test(output.slice(0, 400))) result(t, payload.call_id, true, output);
		}
	}
	if (turns > 0 && requests === 0) unknown.add('requests');
	return { rows, unknown: [...unknown], problems };
}

export function codexReader(root = codexSessions()): Reader {
	return {
		agent: 'codex',
		*list({ projects, sinceMs, onProblem }) {
			const metas = new Map<string, { path: string; meta: Line }>();
			for (const path of rollouts(root)) {
				if (sinceMs !== undefined && statSync(path).mtimeMs < sinceMs) continue;
				const row = firstRow(path);
				const meta = row?.type === 'session_meta' ? row.payload : undefined;
				// The id becomes a file name.
				if (!/^[A-Za-z0-9-]+$/.test(text(meta?.id)) || !text(meta?.cwd)) {
					// An empty file is a session that did not start yet.
					if (statSync(path).size > 0) onProblem?.('codex: a file does not start with a session_meta row');
					continue;
				}
				metas.set(meta.id, { path, meta });
			}
			const parents = new Map([...metas].map(([id, { meta }]) => [id, text(meta.parent_thread_id)]));
			for (const [id, children] of families(parents)) {
				const files = children.map((child) => metas.get(child)!.path);
				const { path, meta } = metas.get(id)!;
				const project = projectOf(meta.cwd);
				if (!projects.test(project)) continue;
				const origin = [text(meta.originator), meta.parent_thread_id ? 'subagent' : ''].filter(Boolean).join(', ');
				yield { id: `codex:${id}`, project, path, files: files.sort(), ...(origin ? { origin } : {}) };
			}
		},
		read({ path, files = [] }: SessionRef) {
			const metaIn = (entries: unknown[]): Line => (entries as Line[]).find((row) => row?.type === 'session_meta')?.payload ?? {};
			const mainEntries = readLines(path);
			const main = convert(mainEntries, '');
			const rootId = text(metaIn(mainEntries).id);
			const rows = [...main.rows];
			const subagents: Record<string, AgentMeta> = {};
			const unknown = new Set<Unknown>(main.unknown);
			const problems = [...main.problems];
			const parts = files.map((file) => {
				const entries = readLines(file);
				const meta = metaIn(entries);
				return { meta, part: convert(entries, text(meta.id)) };
			});
			// The rows of each agent, by agent id: '' for the main agent.
			const rowsOf = new Map<string, unknown[]>([['', main.rows], ...parts.map(({ meta, part }): [string, unknown[]] => [text(meta.id), part.rows])]);
			const parentOf = (meta: Line) => {
				const parent = text(meta.parent_thread_id);
				return parent && parent === rootId ? '' : parent && rowsOf.has(parent) ? parent : undefined;
			};
			// A wrong link is worse than no link: a path names a call only when one subagent of the parent has it.
			const alone = (meta: Line) => parts.filter((other) => parentOf(other.meta) === parentOf(meta) && text(other.meta.agent_path) === text(meta.agent_path)).length === 1;
			for (const { meta, part } of parts) {
				const parentId = parentOf(meta);
				const launch = parentId !== undefined && alone(meta) ? launchOf(rowsOf.get(parentId)!, text(meta.agent_path)) : {};
				subagents[text(meta.id)] = { ...metaOf(meta), ...(parentId === undefined ? {} : { parentId, ...launch }) };
				rows.push(...part.rows);
				for (const name of part.unknown) unknown.add(name);
				problems.push(...part.problems);
			}
			return { rows, subagents, unknown: [...unknown].sort(), problems };
		}
	};
}
