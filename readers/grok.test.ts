import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { priceEvents } from '../session-explorer/build.ts';
import { parseSession } from '../session-explorer/parse.ts';
import { grokReader } from './grok.ts';

const temp = mkdtempSync(join(tmpdir(), 'grok-reader-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const AT = Date.UTC(2026, 1, 10);
const CWD = '/work/my.app';

// One row of `updates.jsonl`, in the shape that Grok 1.0.88 writes.
const row = (second: number, update: object, method = 'session/update') => ({ method, params: { sessionId: 's', _meta: { agentTimestampMs: AT + second * 1000, eventId: 'e' }, update }, timestamp: Math.floor((AT + second * 1000) / 1000) });
const usage = (extra: object = {}) => ({ inputTokens: 1000, cachedReadTokens: 600, cacheCreationTokens: 0, outputTokens: 50, reasoningTokens: 40, totalTokens: 1050, modelCalls: 2, costUsdTicks: 2_000_000_000, modelUsage: { 'grok-4.7-build': {} }, ...extra });

function session(root: string, id: string, rows: object[], { cwd = CWD, mtime = AT }: { cwd?: string; mtime?: number } = {}) {
	const folder = join(root, encodeURIComponent(cwd), id);
	mkdirSync(folder, { recursive: true });
	const path = join(folder, 'updates.jsonl');
	writeFileSync(path, rows.map((value) => JSON.stringify(value)).join('\n') + '\n');
	utimesSync(path, mtime / 1000, mtime / 1000);
	return folder;
}
const kinds = (rows: unknown[]) => parseSession(rows)!.events.map(({ kind, tool, target }) => [kind, tool, target].filter(Boolean).join(' '));
const refsOf = (root: string, options: object = {}) => [...grokReader(root).list({ projects: /./, ...options })].sort((a, b) => a.id.localeCompare(b.id));

test('no folder gives no session', () => {
	assert.deepEqual(refsOf(join(temp, 'absent')), []);
});

test('prompts, calls spread over rows, results, an exit code, the usage of a turn and a cancelled turn', () => {
	const root = join(temp, 'one');
	session(root, '01a1', [
		row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Fix it' } }),
		row(1, { sessionUpdate: 'tool_call', toolCallId: 'c1' }),
		row(1, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', kind: 'read', rawInput: { variant: 'ReadFile', target_file: '/work/my.app/a.ts' } }),
		row(2, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a' } }], rawOutput: { type: 'ReadFile' } }),
		row(3, { sessionUpdate: 'tool_call', toolCallId: 'c2', status: 'in_progress', kind: 'execute', rawInput: { variant: 'Bash', command: 'pnpm test' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } } }),
		row(4, { sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'bad' } }], rawOutput: { exit_code: 1 } }),
		row(4, { sessionUpdate: 'tool_call', toolCallId: 'c4', rawInput: { variant: 'Grep', pattern: 'absent' } }),
		row(4, { sessionUpdate: 'tool_call_update', toolCallId: 'c4', status: 'completed', rawOutput: { type: 'GrepSearch', exit_code: 1, match_count: 0 } }),
		row(5, { sessionUpdate: 'tool_call', toolCallId: 'c3', rawInput: { variant: 'Bash', command: 'rm x' } }),
		row(6, { sessionUpdate: 'tool_call_update', toolCallId: 'c3', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'refused' } }] }),
		row(7, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }),
		row(7, { sessionUpdate: 'hook_execution', runs: [] }, '_x.ai/session/update'),
		row(8, { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: usage(), _meta: { modelId: 'grok-4.7' } }),
		row(9, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'More' } }),
		row(10, { sessionUpdate: 'turn_completed', stop_reason: 'cancelled', usage: usage({ costIsPartial: true }) })
	]);
	const [ref] = refsOf(root);
	assert.deepEqual([ref.id, ref.project], ['grok:01a1', '-work-my-app']);
	const { rows, unknown, problems } = grokReader(root).read(ref);
	assert.deepEqual(kinds(rows), ['prompt', 'tool Read a.ts', 'error Bash pnpm test', 'tool Grep absent', 'error Bash rm x', 'llm', 'prompt', 'llm', 'interrupt']);
	const parsed = parseSession(rows)!;
	assert.deepEqual([parsed.events[0].msg, parsed.events[2].msg, parsed.events[4].msg], ['Fix it', 'Exit code 1', 'refused']);
	const llms = priceEvents(parsed.events, {}).filter(({ kind }) => kind === 'llm');
	// The cost of a partial turn is unknown, not 0.
	assert.deepEqual(llms.map(({ tok, cost }) => [tok!.fresh, tok!.cr, tok!.out, cost]), [[400, 600, 50, 0.2], [400, 600, 50, null]]);
	assert.deepEqual([unknown, problems], [[], []]);
});

test('a prompt with no completed turn, or an incomplete usage, makes the requests unknown', () => {
	const root = join(temp, 'open');
	session(root, '01a1', [row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } })]);
	session(root, '01a2', [row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } }), row(1, { sessionUpdate: 'turn_completed', usage: usage({ usageIsIncomplete: true }) })]);
	const reader = grokReader(root);
	assert.deepEqual(refsOf(root).map((ref) => reader.read(ref).unknown), [['requests'], ['requests']]);
	assert.equal(parseSession(reader.read(refsOf(root)[1]).rows)!.events.find(({ kind }) => kind === 'llm')!.cost, undefined);
});

test('the window, the project, a bad id, a bad folder name and subagents', () => {
	const root = join(temp, 'list');
	const prompt = [row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } }), row(1, { sessionUpdate: 'turn_completed', usage: usage() })];
	session(root, '01new', prompt);
	session(root, '01old', prompt, { mtime: AT - 10_000 });
	session(root, '01other', prompt, { cwd: '/other' });
	const kids = session(root, '01kids', prompt);
	mkdirSync(join(kids, 'subagents'));
	mkdirSync(join(root, encodeURIComponent(CWD), 'bad.id'));
	writeFileSync(join(root, encodeURIComponent(CWD), 'bad.id', 'updates.jsonl'), '');
	mkdirSync(join(root, '%E0%A4%A'));
	writeFileSync(join(root, 'session_search.sqlite'), '');
	const problems: string[] = [];
	const refs = refsOf(root, { projects: /^-work-my-app$/, sinceMs: AT - 1, onProblem: (message: string) => problems.push(message) });
	assert.deepEqual(refs.map(({ id }) => id), ['grok:01kids', 'grok:01new']);
	assert.deepEqual(problems.sort(), ['grok: a session folder has a name that is not a working directory', 'grok: the id of a session is not a plain name']);
	const read = grokReader(root).read(refs[0]);
	assert.deepEqual([read.unknown, read.problems], [['commands', 'requests'], ['grok: the subagents of a session are not read']]);
});

test('an unknown kind is a problem, and a session of unknown kinds fails', () => {
	const root = join(temp, 'strange');
	const prompt = row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } });
	const done = row(1, { sessionUpdate: 'turn_completed', usage: usage() });
	session(root, '01a1', [prompt, done, row(2, { sessionUpdate: 'brand_new' })]);
	assert.deepEqual(grokReader(root).read(refsOf(root)[0]).problems, ['grok: 1 rows of the unknown kind brand_new']);
	session(root, '01a1', [prompt, row(2, { sessionUpdate: 'brand_new' }), row(3, { sessionUpdate: 'brand_new' })]);
	assert.throws(() => grokReader(root).read(refsOf(root)[0]), /grok: more than half/);
});
