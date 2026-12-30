import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { traceTasks } from '../context-tracer/tracer.ts';
import { behaviorOf } from '../session-explorer/behavior.ts';
import { parseSession } from '../session-explorer/parse.ts';
import { codexReader, convert, projectOf } from './codex.ts';

const temp = mkdtempSync(join(tmpdir(), 'codex-reader-'));
after(() => rmSync(temp, { recursive: true, force: true }));

let tick = 0;
const row = (type: string, payload: object, extra: object = {}) => ({ timestamp: new Date(Date.UTC(2026, 1, 10) + 1000 * tick++).toISOString(), type, payload, ...extra });
const meta = (id: string, more: object = {}) => row('session_meta', { id, cwd: '/work/my.app', cli_version: '0.170.0', originator: 'codex_exec', source: 'exec', git: { branch: 'main' }, ...more });
const context = (model = 'gpt-a') => row('turn_context', { model, cwd: '/work/my.app' });
const event = (type: string, more: object = {}) => row('event_msg', { type, ...more });
const item = (type: string, more: object = {}) => event('item_completed', { item: { type, ...more } });
const command = (id: string, cmd: string, code = 0, output = '') => item('CommandExecution', { id, command: ['/bin/zsh', '-lc', cmd], cwd: '/work/my.app', status: code ? 'failed' : 'completed', exit_code: code, aggregated_output: output });
const usage = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 1, total_tokens: input + output });
const record = (id: string, input: number, cached: number, output: number) => row('token_usage_record', { response_id: id, usage: usage(input, cached, output) });
const tokenCount = (total: object, last: object = total) => event('token_count', { info: { total_token_usage: total, last_token_usage: last } });
const llms = (rows: unknown[]) => (parseSession(rows)?.events ?? []).filter((found) => found.kind === 'llm').map((found) => [found.model, found.tok!.fresh, found.tok!.cr, found.tok!.out]);

test('a request is one record by response id: the fresh tokens leave the cached ones out', () => {
	const { rows, unknown, problems } = convert([meta('a'), context(), record('r1', 100, 60, 7), tokenCount(usage(100, 60, 7)), record('r1', 100, 60, 7), context('gpt-b'), record('r2', 50, 0, 3), event('task_complete')], '');
	assert.deepEqual(llms(rows), [['gpt-a', 40, 60, 7], ['gpt-b', 50, 0, 3]]);
	assert.deepEqual([unknown, problems], [[], []]);
});

test('without a record, a request is the difference between two totals, and a total that goes back starts again', () => {
	const { rows } = convert([meta('a'), context(), tokenCount(usage(100, 60, 7)), tokenCount(usage(100, 60, 7)), event('token_count', { info: null }), tokenCount(usage(250, 160, 10)), tokenCount(usage(30, 10, 2), usage(20, 5, 1))], '');
	assert.deepEqual(llms(rows), [['gpt-a', 40, 60, 7], ['gpt-a', 50, 100, 3], ['gpt-a', 15, 5, 1]]);
});

test('a turn that ends with no request leaves the requests unknown', () => {
	assert.deepEqual(convert([meta('a'), event('user_message', { message: 'Go' }), event('task_complete')], '').unknown, ['requests']);
});

test('items: commands, files, MCP, search and a prompt become the calls that the tools read', () => {
	const { rows, unknown } = convert([
		meta('a'), context(),
		item('UserMessage', { id: 'u', content: [{ type: 'text', text: 'Fix it' }] }),
		row('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c', input: 'code' }),
		// A raw call next to the items is the same command.
		row('response_item', { type: 'function_call', name: 'exec_command', call_id: 'x', arguments: '{"cmd":"npm test"}' }),
		command('1', 'npm test', 1, 'assertion failed'),
		item('FileChange', { id: '2', status: 'completed', changes: { '/work/my.app/a.ts': { type: 'update', unified_diff: '' }, 'b.ts': { type: 'add', content: '' } } }),
		command('3', 'npm test'),
		item('McpToolCall', { id: '4', server: 'docs', tool: 'find', status: 'failed', error: { message: 'no' }, arguments: {} }),
		item('Extension', { id: '5', kind: 'web.search', query: 'q' }),
		item('SubAgentActivity', { id: '6', kind: 'started', agent_path: '/root/look' }),
		item('SubAgentActivity', { id: '6', kind: 'completed', agent_path: '/root/look' }),
		event('turn_aborted', { reason: 'interrupted' })
	], '');
	const parsed = parseSession(rows)!;
	assert.deepEqual(parsed.events.map(({ kind, tool, target, msg }) => [kind, tool ?? '', target ?? msg ?? '']), [
		['prompt', '', 'Fix it'],
		['error', 'Bash', 'npm test'],
		['edit', 'Edit', 'a.ts'],
		['edit', 'Write', 'b.ts'],
		['tool', 'Bash', 'npm test'],
		['error', 'MCP', 'docs · find'],
		['tool', 'WebSearch', ''],
		['subagent', 'Agent', 'subagent'],
		['interrupt', '', '']
	]);
	assert.equal(parsed.events[1].msg, 'Exit code 1');
	assert.deepEqual([parsed.title, parsed.branch, unknown], ['Fix it', 'main', []]);
	const [task] = traceTasks(rows).tasks;
	assert.deepEqual([task.verified, task.check], [true, 'passed']);
	const { metrics } = behaviorOf(rows);
	assert.deepEqual([metrics.testRuns, metrics.testFailures, metrics.redGreenCycles, metrics.edits], [2, 1, 1, 2]);
});

test('before the items: commands come from the raw calls, edits and MCP calls from their end events', () => {
	const call = (id: string, cmd: string) => row('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) });
	const output = (id: string, text: string) => row('response_item', { type: 'function_call_output', call_id: id, output: text });
	const { rows, unknown } = convert([
		meta('a', { cli_version: '0.143.0' }), event('user_message', { message: 'Go' }),
		call('1', 'ls'), output('1', 'Chunk ID: x\nProcess exited with code 0\nOutput:\nfile'),
		call('2', 'npm test'), output('2', 'Chunk ID: x\nProcess exited with code 2\nOutput:\nbad'),
		call('3', 'sleep 99'), output('3', 'Chunk ID: x\nProcess running with session ID 4\n'),
		call('4', 'rm x'), output('4', 'exec_command failed: rejected by the user'),
		event('patch_apply_end', { call_id: '5', success: true, changes: { '/work/my.app/a.ts': { type: 'update' } } }),
		event('mcp_tool_call_end', { call_id: '6', invocation: { server: 's', tool: 't', arguments: {} }, result: { Ok: {} } }),
		event('web_search_end', { call_id: '7', query: 'q' })
	], '');
	assert.deepEqual(parseSession(rows)!.events.map(({ kind, tool }) => `${kind} ${tool ?? ''}`.trim()), ['prompt', 'tool Bash', 'error Bash', 'tool Bash', 'error Bash', 'edit Edit', 'tool MCP', 'tool WebSearch']);
	assert.deepEqual(unknown, []);
});

test('an exec call with no item of a tool hides its commands', () => {
	assert.deepEqual(convert([meta('a'), row('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c', input: 'code' }), record('r', 1, 0, 1)], '').unknown, ['commands']);
});

test('a patch in an exec call with no change of a file leaves the commands unknown', () => {
	const exec = row('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c', input: 'await tools.apply_patch("x")' });
	assert.deepEqual(convert([meta('a'), exec, command('1', 'ls')], '').unknown, ['commands']);
	assert.deepEqual(convert([meta('a'), exec, item('FileChange', { id: '2', status: 'completed', changes: {} })], '').unknown, []);
});

test('a fork leaves out the copy of the history of its parent', () => {
	const { rows } = convert([
		meta('child', { forked_from_id: 'p', subagent_history_start_ordinal: 5 }),
		{ ...command('1', 'old'), ordinal: 3 },
		{ ...record('r0', 9, 0, 9), ordinal: 4 },
		{ ...command('2', 'new'), ordinal: 5 },
		{ ...record('r1', 1, 0, 1), ordinal: 6 }
	], 'child');
	assert.deepEqual(llms(rows), [['codex-default', 1, 0, 1]]);
	assert.deepEqual(parseSession(rows)!.events.map(({ target }) => target).filter(Boolean), ['new']);
});

test('an old fork cannot be told from the copy that it starts with: it gives nothing', () => {
	assert.deepEqual(convert([meta('f', { forked_from_id: 'p' }), command('1', 'ls'), tokenCount(usage(9, 0, 9))], 'f'), { rows: [], unknown: ['requests', 'commands'], problems: [] });
});

test('an unknown row is a problem, and a file of unknown rows fails', () => {
	const { problems } = convert([meta('a'), context(), record('r', 1, 0, 1), event('brand_new'), event('brand_new')], '');
	assert.deepEqual(problems, ['codex 0.170.0: 2 rows of the unknown kind event_msg:brand_new']);
	assert.throws(() => convert([meta('a'), item('NewItem'), item('NewItem')], ''), /codex 0\.170\.0: more than half of the rows are unknown/);
});

function write(root: string, id: string, rows: object[], seconds = 2000, end = '\n') {
	mkdirSync(join(root, '2026', '02', '10'), { recursive: true });
	const path = join(root, '2026', '02', '10', `rollout-2026-02-10T00-00-00-${id}.jsonl`);
	writeFileSync(path, rows.map((value) => JSON.stringify(value)).join('\n') + end);
	utimesSync(path, seconds, seconds);
}

test('no Codex folder gives no session', () => {
	assert.deepEqual([...codexReader(join(temp, 'absent')).list({ projects: /./ })], []);
});

test('a subagent of a subagent joins the root, and a subagent with no root in the window is a session', () => {
	const root = join(temp, 'family');
	write(root, 'top', [meta('top', { base_instructions: { text: 'x'.repeat(200_000) } }), context(), command('1', 'ls'), record('r1', 10, 0, 1)], 2000, '\n{"type":"cut');
	write(root, 'mid', [meta('mid', { parent_thread_id: 'top', agent_role: 'explorer', agent_nickname: 'Ada', source: { subagent: { thread_spawn: {} } } }), context('gpt-m'), command('1', 'pwd'), record('r2', 20, 0, 1)]);
	write(root, 'low', [meta('low', { parent_thread_id: 'mid', source: { subagent: { other: 'guardian' } } }), record('r3', 30, 0, 1)]);
	write(root, 'lost', [meta('lost', { parent_thread_id: 'gone' }), record('r4', 1, 0, 1)]);
	write(root, 'old', [meta('old')], 1000);
	write(root, 'bad', [{ timestamp: 'x', type: 'other', payload: {} }]);
	write(root, 'empty', [], 2000, '');
	const problems: string[] = [];
	const reader = codexReader(root);
	const refs = [...reader.list({ projects: /^-work-my-app$/, sinceMs: 2_000_000, onProblem: (message) => problems.push(message) })].sort((a, b) => a.id.localeCompare(b.id));
	assert.deepEqual(refs.map(({ id, origin, files }) => [id, origin, files!.length]), [['codex:lost', 'codex_exec, subagent', 0], ['codex:top', 'codex_exec', 2]]);
	assert.deepEqual(problems, ['codex: a file does not start with a session_meta row']);
	const { rows, subagents } = reader.read(refs[1]);
	assert.deepEqual(subagents, { low: { agentType: 'guardian', parentId: 'mid' }, mid: { agentType: 'explorer', description: 'Ada', parentId: '' } });
	const parsed = parseSession(rows, subagents)!;
	assert.deepEqual(parsed.events.filter(({ kind }) => kind === 'llm').map(({ tok }) => tok!.fresh), [10, 20, 30]);
	// The two commands have the same item id in their own file.
	assert.equal(behaviorOf(rows).metrics.toolCalls, 2);
	assert.deepEqual([...reader.list({ projects: /^-other$/ })], []);
});

test('a subagent names its parent, and the call that started it when one call only has its path', () => {
	const root = join(temp, 'parents');
	const start = (id: string, path: string) => item('SubAgentActivity', { id, kind: 'started', agent_path: path });
	write(root, 'top', [meta('top'), context(), start('6', '/root/look'), start('7', '/root/twin'), start('8', '/root/twin'), record('r1', 10, 0, 1)]);
	write(root, 'mid', [meta('mid', { parent_thread_id: 'top', agent_path: '/root/look' }), context(), start('6', '/root/look/deep'), record('r2', 20, 0, 1)]);
	write(root, 'low', [meta('low', { parent_thread_id: 'mid', agent_path: '/root/look/deep' }), context(), record('r3', 30, 0, 1)]);
	write(root, 'twin', [meta('twin', { parent_thread_id: 'top', agent_path: '/root/twin' }), context(), record('r4', 40, 0, 1)]);
	const reader = codexReader(root);
	const [ref] = [...reader.list({ projects: /./ })];
	const { rows, subagents } = reader.read(ref);
	assert.deepEqual(subagents, {
		low: { agentType: 'subagent', description: '/root/look/deep', parentId: 'mid', toolUseId: 'mid/6' },
		mid: { agentType: 'subagent', description: '/root/look', parentId: '', toolUseId: 'top/6' },
		// Two calls have the path of this subagent: none is named.
		twin: { agentType: 'subagent', description: '/root/twin', parentId: '' }
	});
	const parsed = parseSession(rows, subagents)!;
	const launchOf = (id: string) => parsed.agents.find((agent) => agent.id === id)?.launch;
	const numberOf = (id: string) => parsed.agents.findIndex((agent) => agent.id === id) + 1;
	assert.deepEqual(
		['mid', 'low', 'twin'].map((id) => [id, parsed.agents[numberOf(id) - 1].parent, launchOf(id) === undefined ? 'none' : parsed.events[launchOf(id)!].target]),
		[
			['mid', 0, 'subagent'],
			['low', numberOf('mid'), 'subagent'],
			['twin', 0, 'none']
		]
	);
	assert.deepEqual([parsed.events[launchOf('mid')!].agent, parsed.events[launchOf('low')!].agent], [0, numberOf('mid')]);
});

test('two subagents of one parent with the same path name no call', () => {
	const root = join(temp, 'same-path');
	write(root, 'top', [meta('top'), context(), item('SubAgentActivity', { id: '6', kind: 'started', agent_path: '/root/look' }), record('r1', 10, 0, 1)]);
	write(root, 'one', [meta('one', { parent_thread_id: 'top', agent_path: '/root/look' }), context(), record('r2', 20, 0, 1)]);
	write(root, 'two', [meta('two', { parent_thread_id: 'top', agent_path: '/root/look' }), context(), record('r3', 30, 0, 1)]);
	const reader = codexReader(root);
	const [ref] = [...reader.list({ projects: /./ })];
	assert.deepEqual(reader.read(ref).subagents, {
		one: { agentType: 'subagent', description: '/root/look', parentId: '' },
		two: { agentType: 'subagent', description: '/root/look', parentId: '' }
	});
});

test('an id that is not a plain name is refused: it names the file of the session', () => {
	const root = join(temp, 'ids');
	write(root, 'x', [meta('../../x')]);
	const problems: string[] = [];
	assert.deepEqual([...codexReader(root).list({ projects: /./, onProblem: (message) => problems.push(message) })], []);
	assert.deepEqual(problems, ['codex: a file does not start with a session_meta row']);
});

test('two files that name each other as parent do not loop', () => {
	const root = join(temp, 'loop');
	write(root, 'one', [meta('one', { parent_thread_id: 'two' })]);
	write(root, 'two', [meta('two', { parent_thread_id: 'one' })]);
	assert.deepEqual([...codexReader(root).list({ projects: /./ })].map(({ id, files }) => [id, files!.length]), [['codex:one', 1]]);
});

test('the project is the working directory, written as Claude Code does', () => {
	assert.equal(projectOf('/work/my.app/.worktrees/x_y'), '-work-my-app--worktrees-x-y');
});
