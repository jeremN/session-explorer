import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { claudeReader, readLines } from './claude.ts';

const temp = mkdtempSync(join(tmpdir(), 'claude-reader-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const ids = (refs: Iterable<{ id: string }>) => [...refs].map(({ id }) => id).sort();

test('no Claude Code folder gives no session', () => {
	assert.deepEqual(ids(claudeReader(join(temp, 'absent')).list({ projects: /./ })), []);
});

test('the list keeps the projects of the regex and the files of the window', () => {
	const root = join(temp, 'list');
	for (const [project, id, seconds] of [['-a', 'new', 2000], ['-a', 'old', 1000], ['-b', 'other', 2000]] as const) {
		mkdirSync(join(root, project), { recursive: true });
		const path = join(root, project, `${id}.jsonl`);
		writeFileSync(path, '');
		utimesSync(path, seconds, seconds);
	}
	const reader = claudeReader(root);
	assert.deepEqual(ids(reader.list({ projects: /^-a$/ })), ['new', 'old']);
	assert.deepEqual(ids(reader.list({ projects: /^-a$/, sinceMs: 2_000_000 })), ['new']);
});

test('a session gives its rows, then the rows and the meta of its subagents; a cut line is left out', () => {
	const dir = join(temp, 'read', '-a');
	mkdirSync(join(dir, 's', 'subagents'), { recursive: true });
	writeFileSync(join(dir, 's.jsonl'), '{"n":1}\n{"n":2}\n{"n":');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.jsonl'), '{"n":3}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.meta.json'), '{"agentType":"Explore","description":"Look","secret":1}');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.jsonl'), '{"n":4}\n');
	const reader = claudeReader(join(temp, 'read'));
	const [ref] = reader.list({ projects: /./ });
	const { rows, subagents } = reader.read(ref);
	assert.deepEqual(rows.map((row) => (row as { n: number }).n).sort(), [1, 2, 3, 4]);
	assert.deepEqual(rows.slice(0, 2), [{ n: 1 }, { n: 2 }]);
	assert.deepEqual(subagents, { x: { agentType: 'Explore', description: 'Look' } });
});

test('the meta of a subagent keeps the id of the tool call that started it', () => {
	const dir = join(temp, 'launch', '-a');
	mkdirSync(join(dir, 's', 'subagents'), { recursive: true });
	writeFileSync(join(dir, 's.jsonl'), '{"n":1}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.jsonl'), '{"n":2}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.meta.json'), '{"agentType":"Explore","description":"Look","toolUseId":"toolu_1","spawnDepth":1}');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.jsonl'), '{"n":3}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.meta.json'), '{"agentType":"Plan","description":"Plan","toolUseId":7}');
	const reader = claudeReader(join(temp, 'launch'));
	const [ref] = reader.list({ projects: /./ });
	assert.deepEqual(reader.read(ref).subagents, {
		x: { agentType: 'Explore', description: 'Look', toolUseId: 'toolu_1' },
		y: { agentType: 'Plan', description: 'Plan' }
	});
});

test('a session leaves out the rows that no tool reads, and keeps the lines of a file whole', () => {
	const dir = join(temp, 'slim', '-a');
	mkdirSync(dir, { recursive: true });
	const at = '2026-10-05T08:00:00.000Z';
	const long = 'x'.repeat(300);
	const rows = [
		{ n: 1 },
		{ type: 'ai-title', aiTitle: 'Fix the cart' },
		// With no timestamp, no tool reads these rows.
		{ type: 'api-request-blob', message: { content: long } },
		{ type: 'data-flow-records', records: [long] },
		{ type: 'file-history-snapshot', snapshot: { a: long } },
		// With a timestamp, a row of these types dates the session and names its agent: its short fields stay.
		{ type: 'attachment', timestamp: at, agentId: 'a1', isSidechain: true, cwd: '/work/shop', gitBranch: 'main', count: 2, note: long, attachment: { text: `See https://github.com/acme/shop/pull/12 and https://github.com/acme/shop/pull/12 ${long}` } },
		{ type: 'queue-operation', timestamp: at, content: `${long} https://gitlab.example.com/acme/shop/-/merge_requests/7` },
		{ type: 'api-request', timestamp: at, params: { model: 'm' } },
		// A row that the tools read stays whole, but for the copy of the result.
		{ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: long }] }, toolUseResult: { agentId: 'a1', stdout: `${long} https://github.com/acme/shop/pull/3`, file: { content: long } } },
		{ type: 'user', timestamp: at, message: { content: 'Go' }, toolUseResult: 'Error: no' },
		// A snapshot with a timestamp is not on the list: it stays.
		{ type: 'file-history-snapshot', timestamp: at, snapshot: { a: 1 } }
	];
	const file = join(dir, 's.jsonl');
	writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'));
	assert.deepEqual(readLines(file), rows);
	const reader = claudeReader(join(temp, 'slim'));
	const [ref] = reader.list({ projects: /./ });
	assert.deepEqual(reader.read(ref).rows, [
		{ n: 1 },
		{ type: 'ai-title', aiTitle: 'Fix the cart' },
		{ type: 'attachment', timestamp: at, agentId: 'a1', isSidechain: true, cwd: '/work/shop', gitBranch: 'main', count: 2, links: 'https://github.com/acme/shop/pull/12' },
		{ type: 'queue-operation', timestamp: at, links: 'https://gitlab.example.com/acme/shop/-/merge_requests/7' },
		{ type: 'api-request', timestamp: at },
		{ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: long }] }, toolUseResult: { agentId: 'a1', links: 'https://github.com/acme/shop/pull/3' } },
		{ type: 'user', timestamp: at, message: { content: 'Go' }, toolUseResult: 'Error: no' },
		{ type: 'file-history-snapshot', timestamp: at, snapshot: { a: 1 } }
	]);
});

test('the result of a call keeps its short figures: the time, the tokens and the calls of a subagent', () => {
	const dir = join(temp, 'figures', '-a');
	mkdirSync(dir, { recursive: true });
	const at = '2026-10-05T08:00:00.000Z';
	const long = 'x'.repeat(300);
	const message = { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] };
	writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ type: 'user', timestamp: at, message, toolUseResult: { agentId: 'a1', status: 'completed', isAsync: false, totalDurationMs: 90000, totalTokens: 1200, totalToolUseCount: 7, prompt: long, content: [{ type: 'text', text: long }], usage: { input_tokens: 1 } } }));
	const reader = claudeReader(join(temp, 'figures'));
	const [ref] = reader.list({ projects: /./ });
	assert.deepEqual(reader.read(ref).rows, [{ type: 'user', timestamp: at, message, toolUseResult: { agentId: 'a1', status: 'completed', isAsync: false, totalDurationMs: 90000, totalTokens: 1200, totalToolUseCount: 7 } }]);
});

test('a result that points to a report keeps the size of the report, not its text', () => {
	const dir = join(temp, 'report', '-a');
	mkdirSync(dir, { recursive: true });
	const at = '2026-10-05T08:00:00.000Z';
	const message = { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'The report is in another message.' }] };
	writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ type: 'user', timestamp: at, message, toolUseResult: { agentId: 'a1', handback: 'send', handbackReport: { text: 'r'.repeat(700), toolUseId: 't1' } } }));
	const reader = claudeReader(join(temp, 'report'));
	const [ref] = reader.list({ projects: /./ });
	assert.deepEqual(reader.read(ref).rows, [{ type: 'user', timestamp: at, message, toolUseResult: { agentId: 'a1', handback: 'send', handbackReportChars: 700 } }]);
});
