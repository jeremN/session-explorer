import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';

import { readConfig } from '../core/config.ts';
import { LaunchError, createLauncher, estimate, listSuites } from './launcher.ts';
import type { Launcher, Spawn, Task } from './launcher.ts';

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
	const config = join(root, 'bad-suites.json');
	writeFileSync(config, JSON.stringify({ suites: 'x' }));
	process.env.SESSION_EXPLORER_CONFIG = config;
	try {
		assert.throws(() => listSuites(readConfig(), newOut()), /suites/);
	} finally {
		process.env.SESSION_EXPLORER_CONFIG = join(root, 'no-config.json');
	}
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

// A real child process that plays campaign.ts. FAKE_CAMPAIGN picks what it does.
const FAKE_CAMPAIGN = `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const mode = process.env.FAKE_CAMPAIGN;
if (args.includes('--dry-run')) {
	if (mode === 'fail') { console.error('spec.task.repo: no such repository\\n\\nUsage: node campaign.ts'); process.exit(2); }
	if (value('--resume')) { console.log('cloning'); console.log(JSON.stringify({ id: basename(value('--resume')), runs: args.includes('--rerun') ? 2 : 0, maxUsd: 1.2, gradersUsd: 0 })); process.exit(0); }
	const file = JSON.parse(readFileSync(args[0], 'utf8'));
	console.log(JSON.stringify({ id: 'x', runs: file.specs.length * file.configs.length * file.runs, maxUsd: 7, gradersUsd: null }));
	process.exit(0);
}
if (mode === 'fail') { console.error('the image app:1 is missing'); process.exit(2); }
const dir = value('--resume') ?? join(value('--out'), 'campaigns', value('--id'));
const save = (status, statuses) => writeFileSync(join(dir, 'campaign.json'), JSON.stringify({ schema: 'eval-runner/campaign/v1', id: basename(dir), status, spent: 1.5, gradersSpent: 0.25, results: statuses.map((entry) => ({ status: entry })) }));
process.on('SIGINT', () => { if (mode === 'slow-stop') { console.log('got SIGINT'); setTimeout(() => process.exit(130), 300); return; } if (mode !== 'early') save('interrupted', ['ok', 'interrupted']); console.log('got SIGINT'); process.exit(130); });
console.log('ready');
if (mode !== 'early') {
	mkdirSync(dir, { recursive: true });
	save('running', ['ok', 'error', 'pending', 'interrupted']);
}
if (mode === 'done') { save('done', ['ok', 'ok']); process.exit(0); }
setInterval(() => { if (existsSync(join(dir, 'stop'))) { save('interrupted', ['ok', 'interrupted']); process.exit(130); } }, 20);
setTimeout(() => process.exit(9), 20000);
`;
type Calls = string[][];
const launched = (mode: string, out = newOut()) => {
	const script = join(root, 'fake-campaign.mjs');
	writeFileSync(script, FAKE_CAMPAIGN);
	const dir = suiteDir('My Suite!', {
		'one.json': raw('one'),
		'two.json': raw('two', { budget: { perRunUsd: 0.1, perEvalUsd: 20 }, configs: [{ name: 'harness', model: 'sonnet' }, { name: 'other', model: 'sonnet' }, { name: 'bare', model: 'sonnet' }], graders: [{ name: 'only-two', kind: 'command', command: 'true', timeoutSec: 60 }] })
	});
	const calls: Calls = [];
	const spawn: Spawn = (command, args, options) => {
		calls.push(args);
		assert.equal(command, process.execPath);
		assert.notEqual((options as { shell?: unknown }).shell, true);
		return nodeSpawn(command, args, { ...options, env: { ...process.env, FAKE_CAMPAIGN: mode } });
	};
	const make = () => createLauncher({ suites: () => listSuites({ suites: [dir] }, out), outDir: out, spawn, script });
	return { launcher: make(), make, calls, out, dir, files: () => (existsSync(join(out, 'campaigns', 'launcher')) ? readdirSync(join(out, 'campaigns', 'launcher')) : []) };
};
const body = (extra: Record<string, unknown> = {}) => ({ suite: 'My Suite!', tasks: ['one', 'two'], configs: ['bare', 'harness'], reference: 'bare', runs: 2, graders: ['review'], ...extra });
// The body of a start: the request and the key that plan gives for it.
const planned = (launcher: Launcher, extra: Record<string, unknown> = {}) => ({ ...body(extra), key: launcher.keyOf(body(extra)) });
const until = async (what: () => boolean) => {
	for (let turn = 0; turn < 400; turn++) {
		if (what()) return;
		await new Promise((wake) => setTimeout(wake, 25));
	}
	assert.fail('the wait is over');
};
const status = (code: number) => (error: unknown) => error instanceof LaunchError && error.status === code;

test('start writes the campaign file, starts campaign.ts, and the state follows the run and its stop', async () => {
	const { launcher, calls, out, dir } = launched('run');
	const { id } = await launcher.start(planned(launcher));
	assert.match(id, /^[0-9]{8}-[0-9]{6}-launcher-my-suite$/);
	const file = join(out, 'campaigns', 'launcher', `${id}.json`);
	assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
		name: 'launcher-my-suite', specs: [join(dir, 'one.json'), join(dir, 'two.json')], configs: ['bare', 'harness'], reference: 'bare', runs: 2, graders: ['review'],
		// 4 runs at 2 $ and 4 at 0.1 $. Only the task one has the grader.
		budget: { usd: 8.4, gradersUsd: 3 }
	});
	assert.deepEqual(calls[0].slice(1), [file, '--id', id, '--out', out]);
	await until(() => launcher.current().planned === 4);
	const state = launcher.current();
	assert.deepEqual([state.running, state.id, state.done, state.planned, state.spent, state.resumable], [true, id, 2, 4, 1.75, false]);
	assert.ok(state.log.includes('ready'));
	await assert.rejects(launcher.start(planned(launcher)), (error: unknown) => status(409)(error) && (error as Error).message.includes(id));
	launcher.stop(false);
	assert.ok(existsSync(join(out, 'campaigns', id, 'stop')));
	assert.equal(launcher.current().stopping, 'run');
	await until(() => !launcher.current().running);
	const ended = launcher.current();
	assert.deepEqual([ended.exitCode, ended.resumable, ended.last, ended.status], [130, true, id, 'interrupted']);
	assert.throws(() => launcher.stop(false), status(409));
});

test('a body that names something that is not listed is refused: no file and no child', async () => {
	const { launcher, calls, files } = launched('run');
	const bad: unknown[] = [
		undefined, null, 'x', [], {},
		body({ suite: '../x' }), body({ suite: 1 }), body({ tasks: [] }), body({ tasks: ['../x'] }), body({ tasks: ['one', 'one'] }), body({ tasks: 'one' }),
		body({ configs: ['bare'] }), body({ configs: ['bare', 'bare'] }), body({ configs: ['bare', 'other'] }), body({ configs: ['bare', 'nope'] }),
		body({ reference: 'other' }), body({ reference: undefined }), body({ runs: 0 }), body({ runs: 21 }), body({ runs: 1.5 }), body({ runs: '2' }),
		body({ graders: ['nope'] }), body({ graders: ['only-two'], tasks: ['one'] }), body({ graders: undefined }),
		body({ concurrency: 0 }), body({ concurrency: 17 }), body({ concurrency: 1.5 }), body({ concurrency: '2' }), body({ retries: -1 }), body({ retries: 6 }), body({ retries: null }),
		{ resume: '../x' }, { resume: 1 }, { resume: '20200101-000000-x' }, { resume: 'launcher' }
	];
	for (const entry of bad) {
		await assert.rejects(launcher.start(entry), status(400), JSON.stringify(entry));
		if (!(entry && typeof entry === 'object' && 'resume' in entry)) await assert.rejects(launcher.plan(entry), status(400), JSON.stringify(entry));
	}
	assert.deepEqual([calls.length, files().length], [0, 0]);
	assert.equal(launcher.current().running, false);
});

test('no grader leaves the budget of the graders out', async () => {
	const { launcher, out } = launched('done');
	const { id } = await launcher.start(planned(launcher, { graders: [] }));
	const file = JSON.parse(readFileSync(join(out, 'campaigns', 'launcher', `${id}.json`), 'utf8'));
	assert.deepEqual([file.graders, file.budget], [[], { usd: 8.4 }]);
	await until(() => !launcher.current().running);
	assert.deepEqual([launcher.current().exitCode, launcher.current().resumable], [0, false]);
	await assert.rejects(launcher.start({ resume: id }), status(400));
	// The next one starts.
	await launcher.start(planned(launcher));
	await until(() => !launcher.current().running);
});

test('two starts in the same tick give one campaign and one 409', async () => {
	const { launcher, calls } = launched('run');
	const results = await Promise.allSettled([launcher.start(planned(launcher)), launcher.start(planned(launcher))]);
	assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
	assert.ok(status(409)((results[1] as PromiseRejectedResult).reason));
	assert.equal(calls.length, 1);
	launcher.stop(true);
	await until(() => !launcher.current().running);
});

test('a start that fails releases the slot', async () => {
	const { out, dir } = launched('run');
	let fails = true;
	const script = join(root, 'fake-campaign.mjs');
	const launcher = createLauncher({
		suites: () => listSuites({ suites: [dir] }, out), outDir: out, script,
		spawn: (command, args, options) => (fails ? nodeSpawn(join(root, 'no-such-program'), args, options) : nodeSpawn(command, args, { ...options, env: { ...process.env, FAKE_CAMPAIGN: 'done' } }))
	});
	await assert.rejects(launcher.start(planned(launcher)));
	assert.equal(launcher.current().running, false);
	fails = false;
	await launcher.start(planned(launcher));
	await until(() => !launcher.current().running);
});

test('a child that exits before it writes campaign.json gives its output and its exit code', async () => {
	const { launcher, files } = launched('fail');
	const { id } = await launcher.start(planned(launcher));
	await until(() => !launcher.current().running);
	const state = launcher.current();
	assert.deepEqual([state.id, state.last, state.exitCode, state.resumable, state.planned], [id, id, 2, false, 0]);
	assert.deepEqual(state.log, ['the image app:1 is missing']);
	assert.equal(files().some((file) => file.endsWith('.pid')), false);
});

test('stop now sends SIGINT, and a stop before the folder exists does too', async () => {
	for (const [mode, now] of [['run', true], ['early', false]] as const) {
		const { launcher, out } = launched(mode);
		const { id } = await launcher.start(planned(launcher));
		await until(() => launcher.current().log.includes('ready'));
		launcher.stop(now);
		await until(() => !launcher.current().running);
		assert.ok(launcher.current().log.includes('got SIGINT'), mode);
		assert.equal(existsSync(join(out, 'campaigns', id, 'stop')), false);
	}
});

test('resume starts campaign.ts on the folder, and a running campaign cannot resume', async () => {
	const { launcher, calls, out } = launched('run');
	const { id } = await launcher.start(planned(launcher));
	await until(() => launcher.current().planned === 4);
	await assert.rejects(launcher.start({ resume: id }), status(409));
	launcher.stop(true);
	await until(() => !launcher.current().running);
	assert.deepEqual(await launcher.start({ resume: id }), { id });
	assert.deepEqual(calls[1].slice(1), ['--resume', join(out, 'campaigns', id), '--out', out]);
	await until(() => launcher.current().running && launcher.current().planned === 4);
	launcher.stop(true);
	await until(() => !launcher.current().running);
});

test('a restarted server shows a live campaign as running and keeps its slot, then offers to resume it', async () => {
	const { launcher, make, out } = launched('run');
	const { id } = await launcher.start(planned(launcher));
	await until(() => launcher.current().planned === 4);
	const again = make();
	assert.deepEqual([again.current().running, again.current().id], [true, id]);
	await assert.rejects(again.start(planned(again)), status(409));
	again.close();
	assert.ok(existsSync(join(out, 'campaigns', id, 'stop')));
	await until(() => !launcher.current().running);
	const third = make().current();
	assert.deepEqual([third.running, third.last, third.resumable], [false, id, true]);
	assert.ok(third.log.includes('ready'));
});

test('a pid file of another process does not hold the slot, and a campaign of a terminal that runs does not resume', async () => {
	const { launcher, out } = launched('done');
	const id = '20200101-000000-launcher-old';
	mkdirSync(join(out, 'campaigns', 'launcher'), { recursive: true });
	// The pid of this test: alive, and not that campaign.
	writeFileSync(join(out, 'campaigns', 'launcher', `${id}.pid`), String(process.pid));
	assert.equal(launcher.current().running, false);
	// A campaign that says running: a start from a terminal has no file of the launcher, so it can still run.
	const other = '20200101-000001-terminal';
	mkdirSync(join(out, 'campaigns', other));
	writeFileSync(join(out, 'campaigns', other, 'campaign.json'), JSON.stringify({ schema: 'eval-runner/campaign/v1', id: other, status: 'running', spent: 0, gradersSpent: 0, results: [] }));
	assert.equal(launcher.current().resumable, false);
	await assert.rejects(launcher.start({ resume: other }), status(400));
});

test('plan gives the maximum of the runner, and its error', async () => {
	const good = launched('run');
	assert.deepEqual(await good.launcher.plan(body()), { runs: 8, maxUsd: 7, gradersUsd: null, key: good.launcher.keyOf(body()) });
	assert.equal(good.files().length, 0);
	assert.ok(good.calls[0].includes('--dry-run') && good.calls[0].includes('--json'));
	await assert.rejects(launched('fail').launcher.plan(body()), (error: unknown) => status(400)(error) && (error as Error).message === 'spec.task.repo: no such repository');
});

test('a campaign that a terminal resumes does not resume here', async () => {
	const { launcher, out, calls } = launched('run');
	const { id } = await launcher.start(planned(launcher));
	await until(() => launcher.current().planned === 4);
	launcher.stop(true);
	await until(() => !launcher.current().running);
	const terminal = nodeSpawn(process.execPath, [join(root, 'fake-campaign.mjs'), '--resume', join(out, 'campaigns', id), '--out', out], { env: { ...process.env, FAKE_CAMPAIGN: 'run' }, stdio: 'ignore' });
	try {
		// The file can be half written.
		await until(() => readFileSync(join(out, 'campaigns', id, 'campaign.json'), 'utf8').includes('"status":"running"'));
		await assert.rejects(launcher.start({ resume: id }), status(409));
		assert.equal(calls.length, 1);
	} finally {
		terminal.kill('SIGKILL');
	}
});

test('a start needs the key of its plan: no key, another selection or a changed cap is refused', async () => {
	const { launcher, calls, dir, files } = launched('run');
	const { key } = await launcher.plan(body());
	calls.length = 0;
	for (const bad of [body(), body({ key: 'x' }), body({ key, runs: 3 })]) await assert.rejects(launcher.start(bad), status(400));
	writeFileSync(join(dir, 'one.json'), JSON.stringify(raw('one', { budget: { perRunUsd: 5, perEvalUsd: 20, gradersUsd: 3 } })));
	await assert.rejects(launcher.start(body({ key })), (error: unknown) => status(400)(error) && /changé/.test((error as Error).message));
	assert.deepEqual([calls.length, files().length], [0, 0]);
});

test('a second stop now sends no second SIGINT: the runner would exit at once and lose its results', async () => {
	const { launcher } = launched('slow-stop');
	await launcher.start(planned(launcher));
	await until(() => launcher.current().log.includes('ready'));
	launcher.stop(true);
	assert.equal(launcher.current().stopping, 'now');
	launcher.stop(true);
	await until(() => !launcher.current().running);
	assert.equal(launcher.current().log.filter((line) => line === 'got SIGINT').length, 1);
});

test('a resume removes the stop of the earlier start before the child runs', async () => {
	const { launcher, out } = launched('run');
	const { id } = await launcher.start(planned(launcher));
	await until(() => launcher.current().planned === 4);
	launcher.stop(false);
	await until(() => !launcher.current().running);
	const stop = join(out, 'campaigns', id, 'stop');
	assert.ok(existsSync(stop));
	const again = launcher.start({ resume: id });
	assert.equal(existsSync(stop), false);
	await again;
	launcher.stop(true);
	await until(() => !launcher.current().running);
});

test('a pid file whose process is gone is removed', () => {
	const { launcher, out } = launched('run');
	const file = join(out, 'campaigns', 'launcher', '20200101-000000-launcher-old.pid');
	mkdirSync(join(out, 'campaigns', 'launcher'), { recursive: true });
	for (const text of ['999999', 'x', '']) {
		writeFileSync(file, text);
		assert.equal(launcher.current().running, false);
		assert.equal(existsSync(file), false, text);
	}
});

test('concurrency and retries reach the campaign file, and change the key of the plan', async () => {
	const { launcher, out } = launched('done');
	assert.notEqual(launcher.keyOf(body({ concurrency: 4 })), launcher.keyOf(body()));
	const { id } = await launcher.start(planned(launcher, { concurrency: 4, retries: 2 }));
	const saved = JSON.parse(readFileSync(join(out, 'campaigns', 'launcher', `${id}.json`), 'utf8'));
	assert.deepEqual([saved.concurrency, saved.retries, saved.budget.usd], [4, 2, 8.4]);
	await until(() => !launcher.current().running);
});

test('rerun: a done campaign is measured with --rerun, and starts only with the key of that plan', async () => {
	const { launcher, calls, out } = launched('done');
	const { id } = await launcher.start(planned(launcher));
	await until(() => !launcher.current().running);
	const rerun = { resume: id, rerun: true };
	const plan = await launcher.plan(rerun);
	assert.deepEqual([plan.runs, plan.maxUsd, plan.key], [2, 1.2, launcher.keyOf(rerun)]);
	assert.deepEqual(calls.at(-1)!.slice(1), ['--resume', join(out, 'campaigns', id), '--rerun', '--dry-run', '--json', '--out', out]);
	await assert.rejects(launcher.start(rerun), status(400));
	await assert.rejects(launcher.start({ ...rerun, key: 'other' }), status(400));
	for (const bad of [{ resume: '../x', rerun: true }, { resume: '20200101-000000-none', rerun: true }]) await assert.rejects(launcher.plan(bad), status(400));
	await launcher.start({ ...rerun, key: plan.key });
	assert.deepEqual(calls.at(-1)!.slice(1), ['--resume', join(out, 'campaigns', id), '--rerun', '--out', out]);
	await until(() => !launcher.current().running);
	// The campaign changed since the plan (a real run writes its time and results): the old key no longer starts it.
	const saved = join(out, 'campaigns', id, 'campaign.json');
	writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), spent: 9 }));
	await assert.rejects(launcher.start({ ...rerun, key: plan.key }), status(400));
});
