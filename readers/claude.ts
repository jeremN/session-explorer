// The sessions of Claude Code: <root>/<project>/<id>.jsonl, and <id>/subagents/*.jsonl next to it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { isObject, text } from '../core/guards.ts';
import { fileLines } from '../core/lines.ts';
import type { AgentMeta, Reader } from './reader.ts';

export const claudeProjects = () => join(homedir(), '.claude', 'projects');

// A session of Claude Code can hold a gigabyte of rows. Most of the bytes are in rows and fields that no tool reads,
// and a session read whole can need more memory than Node gives by default. `slim` leaves them out.
// With no timestamp, no tool reads a row of these types.
const UNREAD = new Set(['api-request-blob', 'data-flow-records', 'file-history-snapshot']);
// With a timestamp, a row of these types dates the session and names its agent, and nothing reads its content.
const BULK = new Set(['attachment', 'api-request', 'api-request-shape', 'queue-operation']);
const SHORT = 200;
const LINK = /https?:\/\/[A-Za-z0-9_.~:/?#@!$&'()*+,;=%-]+/g;
// The links of the values that `slim` removes: a tool that looks for a merge request reads the whole row.
const linksIn = (values: unknown[]) => [...new Set(values.flatMap((value) => JSON.stringify(value)?.match(LINK) ?? []))].join(' ');

// The numbers, the booleans and the short strings of an object, and the links of the other values.
function shortFields(value: Record<string, unknown>): Record<string, unknown> {
	const short = ([, field]: [string, unknown]) => typeof field === 'number' || typeof field === 'boolean' || (typeof field === 'string' && field.length <= SHORT);
	const entries = Object.entries(value);
	const links = linksIn(entries.filter((entry) => !short(entry)).map(([, field]) => field));
	return { ...Object.fromEntries(entries.filter(short)), ...(links ? { links } : {}) };
}

// The row without what no tool reads, or undefined for a row that no tool reads. A row of an unknown type stays whole.
function slim(row: unknown): unknown {
	if (!isObject(row)) return row;
	if (!text(row.timestamp)) return UNREAD.has(text(row.type)) ? undefined : row;
	if (BULK.has(text(row.type))) return shortFields(row);
	// The result of a call is in the message too. Its short fields stay: the id of the subagent that the call started,
	// and the time, the tokens and the calls that the subagent took.
	if (isObject(row.toolUseResult)) {
		// A subagent can send its report in another message: the result then holds a note, and the report sits here.
		// Its size stays as a number, its text does not.
		const report = isObject(row.toolUseResult.handbackReport) ? text(row.toolUseResult.handbackReport.text) : '';
		return { ...row, toolUseResult: { ...shortFields(row.toolUseResult), ...(report ? { handbackReportChars: report.length } : {}) } };
	}
	return row;
}

// `keep`: called on each row as it is read, so a row that it leaves out never stays in memory.
function linesOf(file: string, keep?: (row: unknown) => unknown): unknown[] {
	const entries: unknown[] = [];
	for (const line of fileLines(file)) {
		if (!line) continue;
		try {
			const row = keep ? keep(JSON.parse(line)) : JSON.parse(line);
			if (!keep || row !== undefined) entries.push(row);
		} catch {
			// A session that is still being written can end on a partial line.
		}
	}
	return entries;
}

// The rows of a file, whole. One argument only: callers pass this function to `flatMap`.
export const readLines = (file: string): unknown[] => linesOf(file);

export function listJsonl(directory: string) {
	try {
		return readdirSync(directory)
			.filter((name) => name.endsWith('.jsonl'))
			.map((name) => join(directory, name));
	} catch {
		return [];
	}
}

export function readAgentMeta(subagentFiles: string[]) {
	const meta: Record<string, AgentMeta> = {};
	for (const file of subagentFiles) {
		try {
			const { agentType, description, toolUseId } = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
			meta[basename(file, '.jsonl').replace(/^agent-/, '')] = { agentType, description, ...(typeof toolUseId === 'string' ? { toolUseId } : {}) };
		} catch {
			// An old subagent transcript has no meta file. The parser then names it "subagent".
		}
	}
	return meta;
}

export function claudeReader(root = claudeProjects()): Reader {
	const projectsOf = () => {
		try {
			return readdirSync(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw error;
		}
	};
	return {
		agent: 'claude',
		*list({ projects, sinceMs }) {
			for (const project of projectsOf().filter((name) => projects.test(name))) {
				for (const path of listJsonl(join(root, project))) {
					if (sinceMs !== undefined && statSync(path).mtimeMs < sinceMs) continue;
					yield { id: basename(path, '.jsonl'), project, path };
				}
			}
		},
		read({ path }) {
			const subagentFiles = listJsonl(join(path.slice(0, -'.jsonl'.length), 'subagents'));
			return { rows: [path, ...subagentFiles].flatMap((file) => linesOf(file, slim)), subagents: readAgentMeta(subagentFiles) };
		}
	};
}
