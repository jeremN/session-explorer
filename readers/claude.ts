// The sessions of Claude Code: <root>/<project>/<id>.jsonl, and <id>/subagents/*.jsonl next to it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { fileLines } from '../core/lines.ts';
import type { AgentMeta, Reader } from './reader.ts';

export const claudeProjects = () => join(homedir(), '.claude', 'projects');

export function readLines(file: string): unknown[] {
	const entries: unknown[] = [];
	for (const line of fileLines(file)) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line));
		} catch {
			// A session that is still being written can end on a partial line.
		}
	}
	return entries;
}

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
			return { rows: [path, ...subagentFiles].flatMap(readLines), subagents: readAgentMeta(subagentFiles) };
		}
	};
}
