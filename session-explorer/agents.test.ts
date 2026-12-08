import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import type { Reader } from '../readers/reader.ts';
import { agentsOf, buildSessions, configExpectations, expectationCounts, ratesOf } from './build.ts';
import { AGENT_NAMES, adapt, costText, failedRules, known, ruleNames, rulesText, wasteText } from './viewer/adapt.mjs';

const temp = mkdtempSync(join(tmpdir(), 'agents-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const t = (second: number) => `2026-02-10T10:00:${String(second).padStart(2, '0')}.000Z`;
const prompt = { type: 'user', timestamp: t(0), message: { role: 'user', content: 'Go' } };
const request = { type: 'assistant', timestamp: t(1), message: { id: 'm', role: 'assistant', model: 'gpt-a', usage: { input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, output_tokens: 0 }, content: [] } };
const create = (second: number) => [
	{ type: 'assistant', timestamp: t(second), message: { role: 'assistant', content: [{ type: 'tool_use', id: `c${second}`, name: 'Bash', input: { command: 'gh pr create' } }] } },
	{ type: 'user', timestamp: t(second + 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${second}`, content: 'https://github.com/acme/app/pull/7' }] } }
];
const reader = (agent: Reader['agent'], sessions: Record<string, () => ReturnType<Reader['read']>>): Reader => ({
	agent,
	list: () => Object.keys(sessions).map((id) => ({ id, project: '-work', path: id, ...(agent === 'codex' ? { origin: 'Claude Code' } : {}) })),
	read: ({ id }) => sessions[id]()
});
const build = (readers: Reader[], name: string, rates?: Parameters<typeof buildSessions>[0]['rates'], expectations?: Parameters<typeof buildSessions>[0]['expectations']) => {
	const outDir = join(temp, name);
	const result = buildSessions({ readers, outDir, days: 30, projects: /./, now: Date.parse('2026-03-01T00:00:00Z'), ...(rates ? { rates } : {}), ...(expectations ? { expectations } : {}) });
	return { ...result, index: JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8')), outDir };
};

test('a Codex row says its agent, its origin and what it does not say; it changes no figure of Claude Code', () => {
	const claude = reader('claude', { a: () => ({ rows: [prompt, ...create(4)], subagents: {} }) });
	const codex = reader('codex', { 'codex:b': () => ({ rows: [prompt, request, ...create(2)], subagents: {}, unknown: ['commands'], problems: ['codex 9: odd'] }) });
	const alone = build([claude], 'alone');
	const both = build([claude, codex], 'both', ratesOf({ 'gpt-a': { input: 2, output: 10, cacheRead: 0.5 } }));
	const row = both.index.sessions.find((found: { id: string }) => found.id === 'codex:b');
	assert.deepEqual([row.agent, row.apiPrice, row.origin, row.unknown, row.cost, row.mrs], ['codex', true, 'Claude Code', ['commands'], 3, ['acme/app#7']]);
	assert.deepEqual(both.index.sessions.find((found: { id: string }) => found.id === 'a'), alone.index.sessions[0]);
	assert.deepEqual([both.index.waste, both.totalCost], [alone.index.waste, alone.totalCost]);
	assert.deepEqual([both.index.problems, alone.index.problems], [['codex 9: odd'], undefined]);
	assert.ok(existsSync(join(both.outDir, 'sessions', 'codex:b.json')));
});

test('a session that cannot be read is a problem with a count, and the others stay', () => {
	const fails = () => {
		throw new Error('codex 9: more than half of the rows are unknown');
	};
	const { index } = build([reader('codex', { x: fails, y: fails, z: () => ({ rows: [prompt], subagents: {} }) })], 'fails');
	assert.deepEqual(index.problems, ['codex 9: more than half of the rows are unknown (2 files)']);
	assert.equal(index.sessions.length, 1);
});

test('a session that says nothing of its work is a problem with a count, not a silence', () => {
	const fork = () => ({ rows: [], subagents: {}, unknown: ['requests' as const] });
	const empty = () => ({ rows: [], subagents: {} });
	const { index } = build([reader('codex', { x: fork, y: fork, z: empty })], 'silent');
	assert.deepEqual(index.problems, ['codex: a fork cannot be told from its copy, so it is not shown (2 files)']);
});

const failing = (second: number) => [
	{ type: 'assistant', timestamp: t(second), message: { id: `m${second}`, role: 'assistant', model: 'gpt-a', usage: { input_tokens: 1000, output_tokens: 0 }, content: [] } },
	{ type: 'assistant', timestamp: t(second), message: { role: 'assistant', content: [{ type: 'tool_use', id: `f${second}`, name: 'Bash', input: { command: 'pnpm test' } }] } },
	{ type: 'user', timestamp: t(second + 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `f${second}`, is_error: true, content: 'Exit code 1\nno' }] } }
];
// A cold cache by the rule of Claude Code: another agent never gets the finding.
const coldRows = [0, 1].map((n) => ({ type: 'assistant', timestamp: `2026-02-10T1${n}:30:00.000Z`, message: { id: `c${n}`, role: 'assistant', model: 'gpt-a', usage: { input_tokens: 0, cache_creation_input_tokens: 100_000, output_tokens: 0 }, content: [] } }));

test('the waste of another agent has its own block, and the one of Claude Code does not move', () => {
	const loop = () => ({ rows: [prompt, ...failing(2), ...failing(5), ...failing(8), ...coldRows], subagents: {} });
	const claude = reader('claude', { a: loop });
	const alone = build([claude], 'waste-alone');
	const both = build([claude, reader('codex', { 'codex:b': loop, 'codex:c': () => ({ ...loop(), unknown: ['commands'] }) })], 'waste-both');
	assert.equal('wasteByAgent' in alone.index, false);
	assert.deepEqual(both.index.waste, alone.index.waste);
	const files = [alone, both].map(({ outDir }) => JSON.parse(readFileSync(join(outDir, 'waste.json'), 'utf8')));
	const { byAgent, ...rest } = files[1];
	assert.deepEqual(rest, files[0]);
	const block = both.index.wasteByAgent.codex;
	assert.deepEqual([block.loops.count, block.loops.costAtLeast, block.loops.unpriced, block.leftOut, block.unpricedRequests], [1, 0, 2, { commands: 1 }, 10]);
	assert.equal('coldResumes' in block || 'invalidations' in block, false);
	assert.deepEqual([byAgent.codex.loops.length, byAgent.codex.loops[0].session, 'coldResumes' in byAgent.codex], [1, 'codex:b', false]);
});

test('with a session that hides requests, the cost of its subagents is left out', () => {
	const rows = [prompt, { ...request, agentId: 'x', isSidechain: true }];
	const { index } = build([reader('codex', { 'codex:b': () => ({ rows, subagents: { x: {} }, unknown: ['requests'] }), 'codex:c': () => ({ rows, subagents: { x: {} } }) })], 'waste-requests');
	assert.deepEqual([index.wasteByAgent.codex.subagents.runs, index.wasteByAgent.codex.leftOut], [1, { requests: 1 }]);
});

test('the viewer never shows 0 for a waste that has no price', () => {
	const money = (value: number) => `${value} $`;
	assert.deepEqual([wasteText(0, undefined, money), wasteText(0, 2, money), wasteText(3, 2, money)], ['0 $', 'inconnu', '≥ 3 $']);
});

test('agents: a list or a comma list, and an unknown name is refused', () => {
	assert.deepEqual(agentsOf('codex, claude', '--agent'), ['claude', 'codex']);
	assert.deepEqual(agentsOf(['codex'], 'agents'), ['codex']);
	assert.throws(() => agentsOf('gemini', '--agent'), /--agent: unknown agent gemini\. Known: claude, codex, opencode/);
	assert.throws(() => agentsOf([], 'agents'), /a list of agents/);
});

test('prices: a bad price is refused with its field', () => {
	assert.deepEqual(ratesOf({ 'gpt-a': { input: 1, output: 2 } })['gpt-a'], { input: 1, output: 2 });
	assert.throws(() => ratesOf({ 'gpt-a': { input: '1', output: 2 } }), /prices\.gpt-a\.input: a number, in dollars/);
	assert.throws(() => ratesOf({ 'gpt-a': { input: 1, output: 2, cacheRead: 3 } }), /cacheRead: a number from 0 to 1/);
});

test('a flag that does not exist stops the build, and --help starts none', () => {
	const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'build.ts'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: temp } });
	const bad = run('--hlep');
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /--hlep[\s\S]*Usage/);
	assert.equal(run('--days', 'x').status, 2);
	assert.equal(run('--agent', 'nope').status, 2);
	const help = run('--help');
	assert.deepEqual([help.status, /^Usage/.test(help.stdout)], [0, true]);
	assert.doesNotMatch(help.stdout, /sessions written/);
});

test('the viewer: a minimum, an unknown, and the cost of another agent', () => {
	const money = (value: number) => `${value} $`;
	const base = { cost: 3, unpricedRequests: 0, llmRequests: 2 };
	assert.equal(costText(base, money), '3 $');
	assert.equal(costText({ ...base, unpricedRequests: 2 }, money), 'n/a');
	assert.equal(costText({ ...base, agent: 'codex', apiPrice: true }, money), '3 $ au tarif API');
	assert.equal(costText({ ...base, agent: 'opencode' }, money), '3 $');
	assert.equal(costText({ ...base, agent: 'codex', apiPrice: true, unknown: ['requests'] }, money), '≥ 3 $ au tarif API');
	assert.equal(costText({ ...base, agent: 'codex', cost: 0, unpricedRequests: 2 }, money), 'inconnu');
	assert.equal(costText({ agent: 'codex', cost: 0, unpricedRequests: 0, llmRequests: 0, unknown: ['requests'] }, money), 'inconnu');
	assert.deepEqual([known({}, 'commands', 0), known({ unknown: ['commands'] }, 'commands', 0), known({ unknown: ['commands'] }, 'commands', 2)], ['0', 'inconnu', '≥ 2']);
	const S = adapt({ ...base, agent: 'codex', origin: 'Claude Code', project: '-work', start: t(0), branch: 'main' }, { title: 'x', agents: [], events: [{ t: t(0), ta: 0, kind: 'prompt', agent: 0, msg: 'x' }], tasks: [] });
	assert.deepEqual(S.cfg.tags, [AGENT_NAMES.codex, 'lancée par Claude Code', 'main']);
});

const step = (second: number, id: string, name: string, input: Record<string, unknown>) => [
	{ type: 'assistant', cwd: '/work', timestamp: t(second), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
	{ type: 'user', cwd: '/work', timestamp: t(second + 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }
];

test('expectations: each session gets the verdict of the rules of its project, per agent', () => {
	const rules = configExpectations([
		{ name: 'tested after last edit', after: 'test', last: 'edit' },
		{ name: 'no lock', edits: { never: ['**/pnpm-lock.yaml'] } },
		{ name: 'elsewhere', count: 'testRuns', min: 1, projects: '^-other' }
	]);
	const good = [prompt, ...step(2, 'e1', 'Edit', { file_path: '/work/src/a.ts' }), ...step(4, 'b1', 'Bash', { command: 'pnpm test' })];
	const bad = [prompt, ...step(2, 'e2', 'Edit', { file_path: '/work/pnpm-lock.yaml' })];
	const claude = reader('claude', { good: () => ({ rows: good, subagents: {} }), bad: () => ({ rows: bad, subagents: {} }) });
	// A Codex session that hides commands, as an apply_patch in a shell command does: no verdict on its steps or its files.
	const codex = reader('codex', { 'codex:c': () => ({ rows: good, subagents: {}, unknown: ['commands'] }) });
	const { index, rows } = build([claude, codex], 'expect', undefined, rules);
	const byId = (id: string) => index.sessions.find((row: { id: string }) => row.id === id).expectations;
	assert.deepEqual(Object.keys(byId('good')), ['tested after last edit', 'no lock']);
	assert.deepEqual([byId('good')['tested after last edit'].pass, byId('good')['no lock'].pass], [true, true]);
	assert.deepEqual([byId('bad')['tested after last edit'].pass, byId('bad')['no lock']], [false, { pass: false, reason: 'fail, edited pnpm-lock.yaml' }]);
	assert.deepEqual([byId('codex:c')['tested after last edit'].pass, byId('codex:c')['no lock'].pass], [null, null]);
	assert.deepEqual(expectationCounts(rows), {
		claude: { 'tested after last edit': { pass: 1, fail: 1, unknown: 0 }, 'no lock': { pass: 1, fail: 1, unknown: 0 } },
		codex: { 'tested after last edit': { pass: 0, fail: 0, unknown: 1 }, 'no lock': { pass: 0, fail: 0, unknown: 1 } }
	});
	assert.equal(build([claude], 'no-rules').index.sessions[0].expectations, undefined);
	// A session without an edit: the `after` rule does not apply, and a row with no verdict has no field.
	const quiet = reader('claude', { quiet: () => ({ rows: [prompt], subagents: {} }) });
	assert.equal(build([quiet], 'quiet', undefined, configExpectations([{ name: 'tested after last edit', after: 'test', last: 'edit' }])).index.sessions[0].expectations, undefined);
});

test('expectations of the config file: a bad rule is refused with its field', () => {
	assert.throws(() => configExpectations([{ name: 'x', count: 'nothing' }]), /^Error: expectations\[0\]/);
	assert.deepEqual(configExpectations(undefined), []);
});

test('the viewer: the rules of the index, the rules a session does not hold, and its count', () => {
	const rows = [
		{ expectations: { b: { pass: false, reason: 'r' }, a: { pass: true, reason: 'r' }, c: { pass: null, reason: 'r' } } },
		{ expectations: { d: { pass: true, reason: 'r' } } },
		{}
	];
	assert.deepEqual(ruleNames(rows), ['a', 'b', 'c', 'd']);
	assert.deepEqual([failedRules(rows[0]), failedRules(rows[2])], [['b'], []]);
	assert.deepEqual(rows.map(rulesText), ['1 / 3 (1 inconnue)', '1 / 1', undefined]);
});
