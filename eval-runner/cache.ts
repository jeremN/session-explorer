// Run cache: a finished run is reused when the agent would get the same thing again. The key holds the task (base
// commit, prompt, check, hidden tests), the config without its name, and the CLI version. A file of the config counts
// by its content, so a skill or a CLAUDE.md that changes gives a new key. An edit counts by the text it gives.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Spec } from './spec.ts';
import type { RunRecord } from './stats.ts';

// Bump it when the runner changes what a run measures.
const SCHEMA = 'eval-runner-cache/v2';
const KEPT: ReadonlySet<RunRecord['status']> = new Set(['ok', 'timeout', 'budget']);

export type CacheEntry = { evalId: string; record: RunRecord };

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

// A directory counts by the path and content of every file in it, in sorted order.
function contentOf(path: string): string {
	if (!existsSync(path)) return 'missing';
	if (!statSync(path).isDirectory()) return sha(readFileSync(path));
	const files = (readdirSync(path, { recursive: true }) as string[]).map(String).filter((name) => statSync(join(path, name)).isFile()).sort();
	return sha(files.map((name) => `${name}\0${sha(readFileSync(join(path, name)))}`).join('\n'));
}

// `imageId`: the id of the image of task.container, so a rebuilt image gives new runs.
// `edited`: the files that the edits of the config give at the base (edits.ts), by path.
export function cacheKey({ task, baseSha, config, cliVersion, specDir, edited, imageId }: { task: Spec['task']; baseSha: string; config: Record<string, unknown>; cliVersion: string; specDir: string; edited?: { path: string; after: string }[]; imageId?: string }) {
	// The name and the description are labels: they do not change what the agent gets.
	// The expectations read the transcript after the run: they do not change what the agent gets either.
	const { name: _name, description: _description, expectations: _expectations, ...rest } = config;
	const files: Record<string, unknown> = { ...rest };
	for (const field of ['claudeMd', 'userClaudeMd'] as const) {
		const md = rest[field] as { file?: string } | undefined;
		if (md?.file) files[field] = { content: contentOf(md.file) };
	}
	const replaced = rest.files as Record<string, { file?: string; text?: string }> | undefined;
	if (replaced) files.files = Object.fromEntries(Object.entries(replaced).map(([path, entry]) => [path, entry.file ? { content: contentOf(entry.file) } : entry]));
	// Two rules that give the same text share a key. The same rule on a base with another text gets a new key.
	if (rest.edits && edited) files.edits = Object.fromEntries([...edited].sort((a, b) => (a.path < b.path ? -1 : 1)).map(({ path, after }) => [path, { content: sha(after) }]));
	for (const field of ['settings', 'mcpConfig'] as const) if (typeof rest[field] === 'string') files[field] = { content: contentOf(rest[field] as string) };
	for (const field of ['skills', 'plugins'] as const) if (Array.isArray(rest[field])) files[field] = (rest[field] as string[]).map((path) => contentOf(path));
	const prompt = task.prompt ?? (task.promptFile ? contentOf(task.promptFile) : '');
	// services and container only when set: an eval without them keeps the key it had before the fields existed.
	return sha(JSON.stringify({ schema: SCHEMA, baseSha, prompt, timeoutSec: task.timeoutSec, acceptance: task.acceptance, setup: task.setup ?? null, specDir, hiddenTests: task.hiddenTests ?? null, ...(task.services ? { services: task.services } : {}), ...(task.container ? { container: { ...task.container, imageId } } : {}), config: files, cliVersion }));
}

export function readCache(dir: string, key: string): CacheEntry[] {
	const file = join(dir, `${key}.jsonl`);
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as CacheEntry);
}

export function writeCache(dir: string, key: string, evalId: string, records: RunRecord[]) {
	const kept = records.filter((record) => KEPT.has(record.status));
	if (kept.length === 0) return;
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, `${key}.jsonl`), kept.map((record) => `${JSON.stringify({ evalId, record })}\n`).join(''));
}
