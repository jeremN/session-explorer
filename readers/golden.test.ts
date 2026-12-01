// The output of the build and of the tracer on synthetic sessions, byte for byte. The golden file guards the numbers of
// the Claude Code sessions: a change in how the sessions are read must not change it. UPDATE_GOLDEN=1 writes it again,
// for a wanted change of the output only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { configureKnowledge, traceAgents } from '../context-tracer/tracer.ts';
import { buildSessions } from '../session-explorer/build.ts';
import { claudeReader } from './claude.ts';

const temp = mkdtempSync(join(tmpdir(), 'golden-'));
after(() => rmSync(temp, { recursive: true, force: true }));
configureKnowledge({});

const NOW = Date.parse('2026-03-01T00:00:00.000Z');
const golden = join(import.meta.dirname, 'fixtures', 'golden.json');

// One row per second from `start`.
function session(start: string, sessionId: string, agentId?: string) {
	let at = Date.parse(start);
	const rows: object[] = [];
	const add = (row: object, seconds = 1) => {
		rows.push({ timestamp: new Date(at).toISOString(), sessionId, cwd: '/work/app', gitBranch: 'main', ...(agentId ? { isSidechain: true, agentId } : {}), uuid: `${sessionId}-${agentId ?? ''}-${rows.length}`, ...row });
		at += seconds * 1000;
	};
	let calls = 0;
	return {
		rows,
		prompt: (text: string, seconds?: number) => add({ type: 'user', message: { role: 'user', content: text } }, seconds),
		call: (name: string, input: object, result: string, { failed = false, cacheWrite = 0, cacheRead = 0, model = 'claude-opus-4-7' } = {}) => {
			const id = `${sessionId}${agentId ?? ''}call${++calls}`;
			add({ type: 'assistant', requestId: `req-${id}`, message: { id: `msg-${id}`, role: 'assistant', model, content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, cache_creation: { ephemeral_5m_input_tokens: cacheWrite, ephemeral_1h_input_tokens: 0 } } } });
			add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: failed }] } });
		},
		pause: (seconds: number) => { at += seconds * 1000; }
	};
}

function write(path: string, rows: object[], { cut = false, mtime = NOW } = {}) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + (cut ? '\n{"type":"assist' : '\n'));
	utimesSync(path, mtime / 1000, mtime / 1000);
}

function fixture() {
	const root = join(temp, 'projects');
	const one = session('2026-02-10T10:00:00.000Z', 'one');
	one.prompt('Fix the total');
	one.call('Bash', { command: 'qmd query "total" -c brain' }, 'a page');
	one.call('Read', { file_path: '/work/app/total.ts' }, 'code', { cacheWrite: 30_000 });
	one.call('Edit', { file_path: '/work/app/total.ts', old_string: 'a', new_string: 'b' }, 'done', { cacheRead: 30_000 });
	for (let i = 0; i < 3; i++) one.call('Bash', { command: 'npm test' }, 'Exit code 1\nassertion failed', { failed: true, cacheRead: 30_000 });
	one.pause(900);
	one.prompt('Again');
	one.call('Bash', { command: 'npm test' }, 'ok', { cacheWrite: 31_000 });
	one.call('Agent', { description: 'Look', subagent_type: 'Explore', prompt: 'look' }, 'found', { cacheRead: 31_000 });
	one.call('Bash', { command: 'gh pr create --title x' }, 'https://github.com/acme/app/pull/7', { cacheRead: 31_000 });
	write(join(root, '-work-app', 'one.jsonl'), one.rows, { cut: true });
	// Different starts: equal timestamps would let the folder order decide the order of the agents.
	for (const [id, start] of [['aaa', '2026-02-10T10:16:00.000Z'], ['bbb', '2026-02-10T10:17:00.000Z']]) {
		const child = session(start, 'one', id);
		child.prompt('Look');
		child.call('Grep', { pattern: 'x', path: '/work/app' }, 'x', { model: 'claude-haiku-4-5' });
		write(join(root, '-work-app', 'one', 'subagents', `agent-${id}.jsonl`), child.rows);
	}
	writeFileSync(join(root, '-work-app', 'one', 'subagents', 'agent-aaa.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look' }));
	const two = session('2026-02-12T09:00:00.000Z', 'two');
	two.prompt('Rename');
	two.call('Edit', { file_path: '/work/lib/a.ts', old_string: 'a', new_string: 'b' }, 'done', { model: 'unknown-model' });
	write(join(root, '-work-lib', 'two.jsonl'), two.rows);
	const three = session('2026-02-13T09:00:00.000Z', 'three');
	three.prompt('Read');
	three.call('Read', { file_path: '/work/lib/a.ts' }, 'code');
	write(join(root, '-work-lib', 'three.jsonl'), three.rows);
	// Left out: an old start in a file written later, an old file with a start in the window, and a rejected project.
	const old = session('2026-01-01T09:00:00.000Z', 'old');
	old.prompt('Old');
	old.call('Read', { file_path: '/work/lib/a.ts' }, 'code');
	write(join(root, '-work-lib', 'old.jsonl'), old.rows);
	write(join(root, '-work-lib', 'stale.jsonl'), three.rows, { mtime: Date.parse('2026-01-15T00:00:00.000Z') });
	write(join(root, '-other', 'other.jsonl'), three.rows);
	write(join(root, '-work-lib', 'empty.jsonl'), []);
	return root;
}

test('the build and the tracer give the golden output on synthetic Claude Code sessions', () => {
	const outDir = join(temp, 'out');
	const options = { root: fixture(), days: 30, projects: /^-work/, now: NOW };
	const { unpriced } = buildSessions({ ...options, readers: [claudeReader(options.root)], outDir });
	const read = (file: string) => JSON.parse(readFileSync(join(outDir, file), 'utf8'));
	// The order of the folder listing depends on the file system. The waste findings are sorted by the build.
	const files = [...readdirSync(outDir), ...readdirSync(join(outDir, 'sessions')).map((name) => `sessions/${name}`)].filter((name) => name.endsWith('.json')).sort();
	const traced = traceAgents({ ...options, readers: [claudeReader(options.root)] }).agents[0].sessions.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
	const text = `${JSON.stringify({ files: Object.fromEntries(files.map((file) => [file, read(file)])), traced, unpriced: [...unpriced] }, null, '\t')}\n`;
	if (process.env.UPDATE_GOLDEN) {
		mkdirSync(dirname(golden), { recursive: true });
		writeFileSync(golden, text);
	}
	assert.ok(existsSync(golden), 'UPDATE_GOLDEN=1 writes the golden file');
	assert.equal(text, readFileSync(golden, 'utf8'));
});
