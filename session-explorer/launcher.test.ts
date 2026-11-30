import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';

import { estimate, listSuites } from './launcher.ts';
import type { Task } from './launcher.ts';

const EXAMPLES = join(import.meta.dirname, '..', 'eval-runner', 'examples', 'suite');
const savedConfig = process.env.SESSION_EXPLORER_CONFIG;
let root: string;
before(() => {
	root = mkdtempSync(join(tmpdir(), 'launcher-'));
	// No variable of the machine that runs the tests.
	process.env.SESSION_EXPLORER_CONFIG = join(root, 'no-config.json');
});
after(() => {
	if (savedConfig === undefined) delete process.env.SESSION_EXPLORER_CONFIG;
	else process.env.SESSION_EXPLORER_CONFIG = savedConfig;
	rmSync(root, { recursive: true, force: true });
});

const raw = (name: string, extra: Record<string, unknown> = {}) => ({
	name,
	task: { repo: '/repo', base: 'HEAD', summary: `About ${name}.`, prompt: 'Do it.', timeoutSec: 60, acceptance: { command: 'true' }, hiddenTests: { commit: 'abc', paths: ['a.test.ts'] } },
	budget: { perRunUsd: 2, perEvalUsd: 20, gradersUsd: 3 },
	runs: 3,
	configs: [{ name: 'bare', model: 'sonnet', description: 'Nothing.' }, { name: 'harness', model: 'sonnet' }],
	graders: [{ name: 'review', kind: 'command', command: 'true', timeoutSec: 60 }, { name: 'rules', kind: 'pattern', rules: [{ name: 'r', pattern: 'x', severity: 'minor' }] }],
	...extra
});
const suiteDir = (name: string, files: Record<string, unknown>) => {
	const dir = join(mkdtempSync(join(root, 'suites-')), name);
	mkdirSync(dir);
	for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
	return dir;
};
const run = (config: string, cost: number, extra: Record<string, unknown> = {}) => ({ id: `${config}-1`, config, status: 'ok', wallSec: cost * 10, metrics: { cost }, ...extra });
const evalFile = (out: string, path: string, dir: string, name: string, runs: unknown[]) => {
	mkdirSync(join(out, path), { recursive: true });
	writeFileSync(join(out, path, 'eval.json'), JSON.stringify({ schema: 'x', spec: { dir, name }, runs }));
};
const newOut = () => mkdtempSync(join(root, 'out-'));

test('lists the example suite', () => {
	const [suite] = listSuites({ suites: [EXAMPLES] }, newOut());
	assert.equal(suite.name, 'suite');
	assert.deepEqual(suite.errors, []);
	const [task] = suite.tasks;
	assert.equal(task.name, 'format-dollars');
	assert.match(task.summary!, /price formatter/);
	assert.match(task.prompt, /formatDollars/);
	assert.deepEqual(task.configs.map((config) => config.name), ['baseline', 'terse-claude-md']);
	assert.match(task.graders[0].description!, /opus review/);
	assert.deepEqual([task.perRunUsd, task.gradersUsd, task.hiddenTests], [1, 3, []]);
});

test('a spec that does not load is an error beside the good ones, and a missing folder is one error', () => {
	const dir = suiteDir('mixed', { 'good.json': raw('good'), 'bad.json': '{', 'vars.json': raw('vars', { task: { ...raw('x').task, repo: '${MISSING_VARIABLE}' } }), 'notes.md': 'x' });
	const [mixed, missing] = listSuites({ suites: [dir, join(root, 'nowhere')] }, newOut());
	assert.deepEqual(mixed.tasks.map((task) => task.name), ['good']);
	assert.deepEqual(mixed.tasks[0].hiddenTests, ['a.test.ts']);
	assert.deepEqual(mixed.errors.map((error) => error.file), ['bad.json', 'vars.json']);
	assert.match(mixed.errors[1].message, /MISSING_VARIABLE/);
	assert.deepEqual(missing.tasks, []);
	assert.equal(missing.errors.length, 1);
});

test('no suites in the config gives no suite, and a bad value gives an error', () => {
	assert.deepEqual(listSuites({}, newOut()), []);
	assert.throws(() => listSuites({ suites: 'x' as unknown as string[] }, newOut()), /suites/);
});

test('the file named after the spec is the task, and another file with the same name is an error that names both', () => {
	// Sorted by file name, the variant comes first.
	const named = suiteDir('named', { 'one.codex.json': raw('one'), 'one.json': raw('one') });
	const first = suiteDir('first', { 'b.json': raw('one'), 'a.json': raw('one') });
	const suites = listSuites({ suites: [named, first] }, newOut());
	assert.deepEqual(suites.map((suite) => suite.tasks.map((task) => basename(task.file))), [['one.json'], ['a.json']]);
	assert.match(suites[0].errors[0].message, /one\.json/);
	assert.equal(suites[0].errors[0].file, 'one.codex.json');
});

test('two folders with one name get two suite names', () => {
	const dirs = [suiteDir('same', {}), suiteDir('same', {}), suiteDir('same-2', {})];
	const names = listSuites({ suites: dirs }, newOut()).map((suite) => suite.name);
	assert.equal(new Set(names).size, 3);
	assert.equal(names[0], 'same');
});

test('the history of a config is the median of its ok runs, at both depths, for the same folder and name only', () => {
	const dir = suiteDir('history', { 'one.json': raw('one') });
	const out = newOut();
	evalFile(out, 'e1', dir, 'one', [run('bare', 1), run('bare', 100, { status: 'error' }), run('bare', 100, { cached: { evalId: 'x', id: 'bare-1' } })]);
	evalFile(out, 'campaigns/c1/one', dir, 'one', [run('bare', 2, { grades: { review: { status: 'ok', findings: [], costUsd: 0.5 } } }), run('bare', 9, { grades: { review: { status: 'error', findings: [], costUsd: 50 } } })]);
	evalFile(out, 'e2', join(root, 'elsewhere'), 'one', [run('bare', 100)]);
	evalFile(out, 'e3', dir, 'two', [run('bare', 100)]);
	mkdirSync(join(out, 'broken'));
	writeFileSync(join(out, 'broken', 'eval.json'), '{');
	const [task] = listSuites({ suites: [dir] }, out)[0].tasks;
	assert.deepEqual(task.configs, [{ name: 'bare', description: 'Nothing.', usd: 2, sec: 20 }, { name: 'harness' }]);
	assert.deepEqual(task.graders.map(({ name, usd }) => [name, usd]), [['review', 0.5], ['rules', 0]]);
});

const task = (extra: Partial<Task> = {}): Task => ({
	name: 'one', file: '/s/one.json', prompt: 'x', acceptance: 'true', hiddenTests: [], perRunUsd: 2, gradersUsd: 3,
	configs: [{ name: 'bare', usd: 0.5, sec: 60 }, { name: 'harness', usd: 1, sec: 90 }],
	graders: [{ name: 'review', usd: 0.25 }], ...extra
});

test('estimate uses the history, then the caps', () => {
	assert.deepEqual(estimate([task()], ['bare', 'harness'], 2, []), { runs: 4, usd: 3, sec: 300 });
	assert.deepEqual(estimate([task()], ['bare', 'harness'], 2, ['review']), { runs: 4, usd: 4, sec: 300 });
	// No history for harness: the cap of the run, and no time.
	const fresh = task({ configs: [{ name: 'bare', usd: 0.5, sec: 60 }, { name: 'harness' }] });
	assert.deepEqual(estimate([fresh], ['bare', 'harness'], 1, []), { runs: 2, usd: 2.5 });
	// No history for the grader: the budget of the graders, or nothing. Two such graders share one budget.
	const graders = [{ name: 'review' }, { name: 'other' }];
	assert.equal(estimate([task({ graders })], ['bare', 'harness'], 1, ['review', 'other']).usd, 4.5);
	assert.equal(estimate([task({ graders, gradersUsd: undefined })], ['bare', 'harness'], 1, ['review']).usd, 1.5);
	assert.deepEqual(estimate([], ['bare'], 1, []), { runs: 0, usd: 0, sec: 0 });
});
