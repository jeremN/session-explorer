// The sessions of opencode, in a SQLite database that it also keeps its logins in. The reader opens it read-only, and
// names the columns of five tables: session, message and part (opencode 1), session_v2 and session_message (opencode 2).
// A session can be in both sets: the newer set wins.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { projectOf } from './codex.ts';
import { families } from './family.ts';
import type { AgentMeta, Reader, Unknown } from './reader.ts';
import { count, text } from '../core/guards.ts';
import type { Line } from '../core/guards.ts';

export const opencodeDatabase = () => join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');

// The tools of opencode, under the names the tracer knows.
export const OPENCODE_TOOLS: Record<string, string> = { bash: 'Bash', shell: 'Bash', write: 'Write', edit: 'Edit', patch: 'Edit', multiedit: 'Edit', read: 'Read', grep: 'Grep', glob: 'Glob', list: 'LS', webfetch: 'WebFetch', websearch: 'WebSearch', todowrite: 'TodoWrite', task: 'Task' };

export const SQL = {
	sessions1: 'SELECT id, parent_id, directory, title, version, time_updated FROM session',
	sessions2: 'SELECT id, parent_id, fork_session_id, directory, title, version, time_updated FROM session_v2',
	filled2: 'SELECT DISTINCT session_id FROM session_message',
	messages1: 'SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id',
	parts1: 'SELECT message_id, id, data FROM part WHERE session_id = ? ORDER BY id',
	messages2: 'SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq'
};
const TYPES2 = new Set(['user', 'assistant', 'system', 'synthetic', 'idle', 'compaction']);
const PARTS = new Set(['text', 'reasoning', 'tool', 'step-start', 'step-finish', 'patch', 'file', 'snapshot', 'agent', 'compaction', 'subtask', 'retry']);

type Session = { id: string; parent: string; fork: boolean; directory: string; title: string; version: string; updated: number; v2: boolean };

function open(path: string): DatabaseSync {
	// A Node built without SQLite has no such module.
	const sqlite = process.getBuiltinModule('node:sqlite');
	if (!sqlite) throw new Error('opencode: this Node has no node:sqlite, so its sessions are not read');
	return new sqlite.DatabaseSync(path, { readOnly: true });
}

function parse(data: unknown): Line {
	try {
		const value = JSON.parse(text(data));
		return typeof value === 'object' && value !== null ? value : {};
	} catch {
		return {};
	}
}

function sessionsOf(db: DatabaseSync): Map<string, Session> {
	const rows = (sql: string) => {
		try {
			return db.prepare(sql).all() as Line[];
		} catch (error) {
			// An older opencode has no tables of the second set, and a newer one can drop the first.
			if (/no such table/.test((error as Error).message)) return undefined;
			throw error;
		}
	};
	const [one, two, filled] = [rows(SQL.sessions1), rows(SQL.sessions2), rows(SQL.filled2)];
	if (!one && !two) throw new Error('opencode: the database has no known table of sessions');
	const written = new Set((filled ?? []).map((row) => row.session_id));
	const found = new Map<string, Session>();
	const add = (row: Line, v2: boolean) => found.set(text(row.id), { id: text(row.id), parent: text(row.parent_id), fork: Boolean(row.fork_session_id), directory: text(row.directory), title: text(row.title), version: text(row.version), updated: count(row.time_updated), v2 });
	for (const row of one ?? []) add(row, false);
	for (const row of two ?? []) if (written.has(row.id) || !found.has(text(row.id))) add(row, true);
	return found;
}

function read(db: DatabaseSync, session: Session, agentId: string): { rows: unknown[]; unknown: Unknown[]; problems: string[] } {
	// No fork was met: nothing is known of what it copies.
	if (session.fork) return { rows: [], unknown: ['commands', 'requests'], problems: [] };
	const rows: unknown[] = [];
	const strange = new Map<string, number>();
	let total = 0;
	const note = (kind: string, known: boolean) => {
		total++;
		if (!known) strange.set(kind, (strange.get(kind) ?? 0) + 1);
	};
	const row = (type: string, ms: unknown, message: Line) => {
		if (count(ms) > 0) rows.push({ sessionId: session.id, cwd: session.directory, ...(agentId ? { agentId, isSidechain: true } : {}), type, timestamp: new Date(count(ms)).toISOString(), message: { role: type, ...message } });
	};
	const prompt = (ms: unknown, content: string) => row('user', ms, { content });
	const request = (ms: unknown, id: string, model: unknown, tokens: Line | undefined, cost: unknown) => {
		const usage = { input_tokens: count(tokens?.input), cache_read_input_tokens: count(tokens?.cache?.read), cache_creation_input_tokens: count(tokens?.cache?.write), output_tokens: count(tokens?.output) + count(tokens?.reasoning) };
		if (Object.values(usage).every((value) => value === 0)) return;
		// opencode 2 reports a cost of 0 for billed tokens: the cost is unknown, not 0.
		row('assistant', ms, { id: `opencode/${id}`, model: text(model) || 'opencode-default', usage, content: [], ...(count(cost) > 0 ? { reportedCostUsd: cost } : {}) });
	};
	const tool = (id: string, name: string, state: Line, from: unknown, to: unknown) => {
		const input = { ...(state.input ?? {}) };
		// opencode 1 names the file `filePath`, opencode 2 names it `path`.
		const file = input.filePath ?? input.path;
		if (typeof file === 'string') input.file_path = file;
		const call = `${session.id}/${id}`;
		row('assistant', from, { content: [{ type: 'tool_use', id: call, name: OPENCODE_TOOLS[name] ?? name, input }] });
		if (state.status !== 'completed' && state.status !== 'error') return;
		const exit = state.metadata?.exit;
		const bad = typeof exit === 'number' && exit !== 0;
		const output = text(state.output) || text(state.metadata?.output) || (Array.isArray(state.content) ? state.content.map((block: Line) => text(block?.text)).join('\n') : '');
		const error = text(state.error) || text(state.error?.message);
		// The same first line as Claude Code for an exit code: the waste finder reads it.
		row('user', count(to) || from, { content: [{ type: 'tool_result', tool_use_id: call, is_error: bad || state.status === 'error', content: error || (bad ? `Exit code ${exit}\n${output}` : output) }] });
	};
	const aborted = (ms: unknown) => row('user', ms, { content: [{ type: 'text', text: '[Request interrupted by user]' }] });

	if (session.v2) {
		for (const { id, type, data } of db.prepare(SQL.messages2).all(session.id) as Line[]) {
			const message = parse(data);
			note(`message ${type}`, TYPES2.has(type));
			const created = message.time?.created;
			if (type === 'user') prompt(created, text(message.text));
			if (type !== 'assistant') continue;
			for (const part of Array.isArray(message.content) ? message.content : []) {
				note(`content ${part?.type}`, PARTS.has(part?.type));
				if (part?.type === 'tool') tool(text(part.id), text(part.name), part.state ?? {}, part.time?.ran ?? part.time?.created, part.time?.completed);
			}
			request(message.time?.completed ?? created, text(id), message.model?.id, message.tokens, message.cost);
			if (message.error?.type === 'aborted') aborted(message.time?.completed ?? created);
		}
	} else {
		const parts = new Map<string, Line[]>();
		for (const { message_id, id, data } of db.prepare(SQL.parts1).all(session.id) as Line[]) parts.set(message_id, [...(parts.get(message_id) ?? []), { ...parse(data), id }]);
		for (const { id, data } of db.prepare(SQL.messages1).all(session.id) as Line[]) {
			const message = parse(data);
			const created = message.time?.created;
			note(`message ${message.role}`, message.role === 'user' || message.role === 'assistant');
			const own = parts.get(id) ?? [];
			for (const part of own) {
				note(`part ${part.type}`, PARTS.has(part.type));
				if (part.type === 'tool') tool(text(part.callID) || text(part.id), text(part.tool), part.state ?? {}, part.state?.time?.start ?? created, part.state?.time?.end);
			}
			if (message.role === 'user') prompt(created, own.filter((part) => part.type === 'text' && !part.synthetic).map((part) => text(part.text)).join('\n'));
			if (message.role !== 'assistant') continue;
			request(message.time?.completed ?? created, text(id), message.modelID, message.tokens, message.cost);
			if (message.error?.name === 'MessageAbortedError') aborted(message.time?.completed ?? created);
		}
	}
	if (session.title && !agentId) rows.push({ type: 'custom-title', customTitle: session.title });
	const version = session.version || 'unknown version';
	const strangeRows = [...strange.values()].reduce((sum, n) => sum + n, 0);
	if (strangeRows * 2 > total) throw new Error(`opencode ${version}: more than half of the rows are unknown`);
	return { rows, unknown: [], problems: [...strange].map(([kind, n]) => `opencode ${version}: ${n} rows of the unknown kind ${kind}`) };
}

export function opencodeReader(path = opencodeDatabase()): Reader {
	return {
		agent: 'opencode',
		*list({ projects, sinceMs, onProblem }) {
			if (!existsSync(path)) return;
			let sessions: Map<string, Session>;
			try {
				const db = open(path);
				try {
					sessions = sessionsOf(db);
				} finally {
					db.close();
				}
			} catch (error) {
				const { message } = error as Error;
				onProblem?.(message.startsWith('opencode:') ? message : `opencode: the database cannot be read (${message})`);
				return;
			}
			const recent = [...sessions.values()].filter((session) => sinceMs === undefined || session.updated >= sinceMs);
			const parents = new Map<string, string>();
			for (const { id, parent } of recent) {
				// The id becomes a file name.
				if (/^[A-Za-z0-9_-]+$/.test(id)) parents.set(id, parent);
				else onProblem?.('opencode: the id of a session is not a plain name');
			}
			for (const [id, files] of families(parents)) {
				const session = sessions.get(id)!;
				const project = projectOf(session.directory);
				if (projects.test(project)) yield { id: `opencode:${id}`, project, path, files: files.sort(), ...(session.parent ? { origin: 'subagent' } : {}) };
			}
		},
		read({ id, files = [] }) {
			const db = open(path);
			try {
				const sessions = sessionsOf(db);
				const get = (name: string) => {
					const session = sessions.get(name);
					if (!session) throw new Error('opencode: a session left the database during the build');
					return session;
				};
				const mainId = id.slice('opencode:'.length);
				const main = read(db, get(mainId), '');
				const rows = [...main.rows];
				const subagents: Record<string, AgentMeta> = {};
				const unknown = new Set<Unknown>(main.unknown);
				const problems = [...main.problems];
				for (const file of files) {
					const child = get(file);
					const part = read(db, child, file);
					const parentId = child.parent === mainId ? '' : files.includes(child.parent) ? child.parent : undefined;
					subagents[file] = { agentType: 'subagent', ...(child.title ? { description: child.title } : {}), ...(parentId === undefined ? {} : { parentId }) };
					rows.push(...part.rows);
					for (const name of part.unknown) unknown.add(name);
					problems.push(...part.problems);
				}
				return { rows, subagents, unknown: [...unknown].sort(), problems };
			} finally {
				db.close();
			}
		}
	};
}
