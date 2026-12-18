import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import { planCampaign, runCampaign, validateCampaign } from './campaign.ts';
import { realExec } from './exec.ts';
import type { Exec, ExecOptions } from './exec.ts';
import { SpecError } from './spec-error.ts';
import type { Spec } from './spec.ts';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
let root: string;
let repo: string;
let tmp: string;
let projects: string;
const saved = { tmpdir: process.env.TMPDIR, projects: process.env.EVAL_RUNNER_PROJECTS_DIR, mode: process.env.FAKE_CLAUDE_MODE };

const git = async (cwd: string, ...args: string[]) => {
	const result = await realExec('git', args, { cwd });
	assert.equal(result.code, 0, result.stderr);
};
before(async () => {
	root = mkdtempSync(join(tmpdir(), 'eval-campaign-'));
	repo = join(root, 'repo');
	tmp = join(root, 'tmp');
	projects = join(root, 'projects');
	mkdirSync(repo);
	mkdirSync(tmp);
	mkdirSync(projects);
	process.env.TMPDIR = tmp;
	process.env.EVAL_RUNNER_PROJECTS_DIR = projects;
	await git(repo, 'init', '-q', '-b', 'main');
	await git(repo, 'config', 'user.email', 'test@localhost');
	await git(repo, 'config', 'user.name', 'test');
	writeFileSync(join(repo, 'a.txt'), 'one\n');
	await git(repo, 'add', '-A');
	await git(repo, 'commit', '-q', '-m', 'init');
});
after(() => {
	for (const [key, value] of [['TMPDIR', saved.tmpdir], ['EVAL_RUNNER_PROJECTS_DIR', saved.projects], ['FAKE_CLAUDE_MODE', saved.mode]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

const specFile = (name: string, configs = ['base', 'tested'], extra: Record<string, unknown> = {}) => {
	const path = join(root, 'specs', `${name}.json`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify({
			name,
			task: { repo, prompt: 'Make the change.', timeoutSec: 60, acceptance: { command: 'grep -q "agent was here" agent-output.txt' } },
			budget: { perRunUsd: 1, perEvalUsd: 6 },
			runs: 3,
			configs: configs.map((config) => ({ name: config, model: 'sonnet' })),
			...extra
		})
	);
	return path;
};
const campaignFile = (name: string, extra: Record<string, unknown> = {}) => {
	const path = join(root, `${name}.json`);
	writeFileSync(path, JSON.stringify({ name, specs: [specFile('alpha'), specFile('beta')], reference: 'base', runs: 2, budget: { usd: 50 }, ...extra }));
	return path;
};

// A silent console, so the tests do not print the progress lines of the campaigns.
async function quiet<T>(work: () => Promise<T>): Promise<{ result: T; out: string }> {
	const lines: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...args: unknown[]) => void lines.push(args.join(' '));
	console.error = (...args: unknown[]) => void lines.push(args.join(' '));
	try {
		return { result: await work(), out: lines.join('\n') };
	} finally {
		console.log = log;
		console.error = error;
	}
}

type Call = { command: string; args: string[]; cwd?: string };
// An exec that records each call, and lets a test act on the calls of the agent.
function spy(onAgent?: (number: number, options: ExecOptions) => Promise<ExecOptions | { result: Awaited<ReturnType<Exec>> }> | ExecOptions | { result: Awaited<ReturnType<Exec>> }) {
	const calls: Call[] = [];
	let agentCalls = 0;
	let running = 0;
	let peak = 0;
	const exec: Exec = async (command, args, options = {}) => {
		calls.push({ command, args, cwd: options.cwd });
		if (command !== FAKE || args.includes('--version')) return realExec(command, args, options);
		agentCalls += 1;
		running += 1;
		peak = Math.max(peak, running);
		try {
			const change = onAgent ? await onAgent(agentCalls, options) : options;
			if ('result' in change) return change.result;
			return await realExec(command, args, change);
		} finally {
			running -= 1;
		}
	};
	return { exec, calls, agents: () => calls.filter((call) => call.command === FAKE && !call.args.includes('--version')), peak: () => peak };
}
const wait = (ms: number) => new Promise((wake) => setTimeout(wake, ms));
// The order in which the agents started: "<spec>/<run id>", read from the clone of each call.
const startOrder = (calls: Call[]) => calls.filter((call) => call.command === FAKE && !call.args.includes('--version')).map((call) => `${basename(dirname(call.cwd!)).replace(/^.*-(alpha|beta)$/, '$1')}/${basename(call.cwd!)}`);
const campaignDirOf = (out: string) => join(out, 'campaigns', readdirSync(join(out, 'campaigns')).find((name) => name !== 'index.json')!);
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const argv = (file: string, out: string, ...more: string[]) => [file, '--claude', FAKE, '--out', out, ...more];

const fakeSpec = (name: string, configs: string[]) => ({ name, dir: root, runs: 3, configs: configs.map((entry) => ({ name: entry })), budget: { perRunUsd: 1, perEvalUsd: 5 }, task: {} }) as unknown as Spec;
const load = (specs: Record<string, string[]>) => (path: string) => {
	const name = basename(path, '.json');
	if (!specs[name]) throw new SpecError(`${path}: cannot read the file (ENOENT)`);
	return fakeSpec(name, specs[name]);
};
const valid = { name: 'cmp', specs: ['a.json', 'b.json'], reference: 'base', runs: 3, budget: { usd: 10 } };
const both = load({ a: ['base', 'tested', 'extra'], b: ['base', 'tested', 'other'], c: ['base', 'tested'] });

test('a campaign file is validated like a spec: each error names the field', () => {
	const bad = (patch: Record<string, unknown>, pattern: RegExp) => assert.throws(() => validateCampaign({ ...valid, specs: ['c.json'], ...patch }, root, both), (error: Error) => error instanceof SpecError && pattern.test(error.message), JSON.stringify(patch));
	bad({ name: 'Bad Name' }, /campaign\.name/);
	bad({ name: undefined }, /campaign\.name/);
	bad({ specs: [] }, /campaign\.specs/);
	bad({ specs: ['ghost.json'] }, /ghost\.json/);
	bad({ reference: undefined }, /campaign\.reference/);
	bad({ reference: 'ghost' }, /campaign\.reference.*ghost/);
	bad({ runs: 0 }, /campaign\.runs/);
	bad({ runs: undefined }, /campaign\.runs/);
	bad({ order: 'random' }, /campaign\.order/);
	bad({ concurrency: 0 }, /campaign\.concurrency/);
	bad({ retries: -1 }, /campaign\.retries/);
	bad({ budget: undefined }, /campaign\.budget/);
	bad({ budget: { usd: 0 } }, /campaign\.budget\.usd/);
	bad({ budget: { usd: 5, gradersUsd: -1 } }, /campaign\.budget\.gradersUsd/);
	bad({ budget: { usd: 5, extra: 1 } }, /campaign\.budget\.extra: unknown field/);
	bad({ surprise: 1 }, /campaign\.surprise: unknown field/);
	bad({ specs: ['c.json', 'c.json'] }, /duplicate/);
	bad({ configs: ['base'] }, /campaign\.configs/);
});

test('the defaults: interleaved, one run at a time, no retry, every config of the specs', () => {
	const campaign = validateCampaign({ ...valid, specs: ['c.json'] }, root, both);
	assert.deepEqual([campaign.order, campaign.concurrency, campaign.retries, campaign.configs], ['interleaved', 1, 0, ['base', 'tested']]);
	assert.equal(campaign.specs[0].spec.runs, 3);
	assert.equal(campaign.budget.gradersUsd, undefined);
});

test('specs with different configs are an error, unless configs names the common ones', () => {
	assert.throws(() => validateCampaign(valid, root, both), /extra|other/);
	const campaign = validateCampaign({ ...valid, runs: 5, configs: ['tested', 'base'] }, root, both);
	assert.deepEqual(campaign.configs, ['tested', 'base']);
	for (const { spec } of campaign.specs) {
		assert.deepEqual(spec.configs.map((config) => config.name), ['tested', 'base']);
		assert.equal(spec.runs, 5);
	}
	// A config that one spec lacks cannot be in `configs`.
	assert.throws(() => validateCampaign({ ...valid, configs: ['base', 'extra'] }, root, both), /campaign\.configs.*extra/);
});

test('the reference must be one of the configs, and there must be another config to compare', () => {
	assert.throws(() => validateCampaign({ ...valid, specs: ['c.json'], configs: ['tested'] }, root, both), /campaign\.reference/);
	assert.throws(() => validateCampaign({ ...valid, specs: ['c.json'], configs: ['base'] }, root, both), /campaign\.configs/);
});

test('the specs resolve against the folder of the campaign file', () => {
	const seen: string[] = [];
	validateCampaign({ ...valid, specs: ['specs/a.json', '/abs/b.json'] }, '/where/it/is', (path) => {
		seen.push(path);
		return fakeSpec(basename(path, '.json'), ['base', 'tested']);
	});
	assert.deepEqual(seen, ['/where/it/is/specs/a.json', '/abs/b.json']);
});

const specs = [{ name: 'alpha' }, { name: 'beta' }];
test('interleaved order: run by run, spec by spec, config by config', () => {
	const keys = planCampaign(specs, ['base', 'tested'], 2, 'interleaved').map((job) => job.key);
	assert.deepEqual(keys, ['alpha/base-1', 'alpha/tested-1', 'beta/base-1', 'beta/tested-1', 'alpha/base-2', 'alpha/tested-2', 'beta/base-2', 'beta/tested-2']);
});

test('grouped order: spec, then config, then run', () => {
	const keys = planCampaign(specs, ['base', 'tested'], 2, 'grouped').map((job) => job.key);
	assert.deepEqual(keys, ['alpha/base-1', 'alpha/base-2', 'alpha/tested-1', 'alpha/tested-2', 'beta/base-1', 'beta/base-2', 'beta/tested-1', 'beta/tested-2']);
});

test('a plan leaves out the runs that already have a record', () => {
	const keys = planCampaign(specs, ['base', 'tested'], 2, 'interleaved', new Set(['alpha/base-1', 'beta/tested-2'])).map((job) => job.key);
	assert.equal(keys.length, 6);
	assert.ok(!keys.includes('alpha/base-1') && !keys.includes('beta/tested-2'));
});

test('--dry-run prints the plan in order, and writes and runs nothing', async () => {
	const out = join(root, 'dry-out');
	const probe = spy();
	const { result, out: text } = await quiet(() => runCampaign(argv(campaignFile('dry'), out, '--dry-run'), probe.exec));
	assert.equal(result, 0);
	assert.equal(existsSync(out), false);
	assert.deepEqual(probe.agents(), []);
	const lines = text.split('\n').filter((line) => /^\[\d+\] /.test(line));
	assert.deepEqual(lines.map((line) => line.split(' ').slice(1, 3).join('/')), ['alpha/base-1', 'alpha/tested-1', 'beta/base-1', 'beta/tested-1', 'alpha/base-2', 'alpha/tested-2', 'beta/base-2', 'beta/tested-2']);
	assert.match(text, /8 runs/);
	assert.match(text, /Maximum spend: 8 \$ \(budget 50 \$, per run 1 \$\)/);
	assert.deepEqual(readdirSync(join(tmp)), []);
});

test('an invalid campaign file or option exits 2 and names the problem', async () => {
	const probe = spy();
	const bad = join(root, 'bad-campaign.json');
	writeFileSync(bad, JSON.stringify({ name: 'bad' }));
	for (const args of [[bad], ['--nope'], [], [campaignFile('args'), '--resume']]) {
		const { result, out } = await quiet(() => runCampaign(args, probe.exec));
		assert.equal(result, 2, out);
	}
	assert.deepEqual(probe.agents(), []);
});

test('a campaign writes one eval dir per spec, campaign.json with the report, and an index', async () => {
	const out = join(root, 'out-normal');
	const { result } = await quiet(() => runCampaign(argv(campaignFile('normal'), out), spy().exec));
	assert.equal(result, 0);
	const dir = campaignDirOf(out);
	const campaign = readJson(join(dir, 'campaign.json'));
	assert.equal(campaign.schema, 'eval-runner/campaign/v1');
	assert.equal(campaign.status, 'done');
	assert.equal(campaign.reference, 'base');
	assert.equal(campaign.results.length, 8);
	assert.ok(campaign.results.every((entry: { status: string; attempts: number }) => entry.status === 'ok' && entry.attempts === 1));
	assert.equal(campaign.spent, 4.8);
	for (const name of ['alpha', 'beta']) {
		const saved = readJson(join(dir, name, 'eval.json'));
		assert.equal(saved.schema, 'eval-runner/v1');
		assert.equal(saved.name, name);
		assert.equal(saved.runs.length, 4);
		assert.deepEqual(saved.configs.map((config: { name: string; pass: { n: number } }) => [config.name, config.pass.n]), [['base', 2], ['tested', 2]]);
		for (const run of saved.runs) assert.ok(existsSync(join(dir, name, 'runs', run.id, 'diff.patch')));
	}
	assert.deepEqual(campaign.specs.map((entry: { name: string }) => entry.name), ['alpha', 'beta']);
	assert.equal(campaign.report.configs[0].name, 'tested');
	assert.equal(campaign.report.configs[0].pooled.pass.config.n, 4);
	const index = readJson(join(out, 'campaigns', 'index.json'));
	assert.deepEqual([index.campaigns[0].id, index.campaigns[0].name, index.campaigns[0].runs], [campaign.id, 'normal', 8]);
	// The campaign dir is not an eval of the plain index.
	assert.equal(existsSync(join(out, 'index.json')), false);
	assert.deepEqual(readdirSync(join(tmp, 'eval-runner')), []);
});

test('interleaved runs start in plan order, and grouped runs in spec order', async () => {
	const interleaved = spy();
	await quiet(() => runCampaign(argv(campaignFile('order-i'), join(root, 'out-order-i'), '--no-grade'), interleaved.exec));
	assert.deepEqual(startOrder(interleaved.calls).slice(0, 5), ['alpha/base-1', 'alpha/tested-1', 'beta/base-1', 'beta/tested-1', 'alpha/base-2']);
	const grouped = spy();
	await quiet(() => runCampaign(argv(campaignFile('order-g', { order: 'grouped' }), join(root, 'out-order-g')), grouped.exec));
	assert.deepEqual(startOrder(grouped.calls).slice(0, 5), ['alpha/base-1', 'alpha/base-2', 'alpha/tested-1', 'alpha/tested-2', 'beta/base-1']);
});

test('never more runs at once than the concurrency', async () => {
	// A barrier, not a fixed wait: each agent waits until 3 agents ran at once. The setup of a run (a git clone) can
	// take longer than a fixed wait on a busy machine, and then the runs do not overlap. The time limit stops a scheduler
	// that never runs 3 agents at once: the peak then stays below 3 and the test fails.
	let inside = 0;
	let open = false;
	const opened: Array<() => void> = [];
	const probe = spy(async (_number, options) => {
		inside += 1;
		if (inside >= 3 && !open) {
			open = true;
			for (const wake of opened.splice(0)) wake();
		}
		if (!open) {
			let timer: NodeJS.Timeout | undefined;
			await new Promise<void>((wake) => {
				opened.push(wake);
				timer = setTimeout(wake, 10_000);
			});
			clearTimeout(timer);
		}
		inside -= 1;
		return options;
	});
	const { result } = await quiet(() => runCampaign(argv(campaignFile('conc', { concurrency: 3 }), join(root, 'out-conc')), probe.exec));
	assert.equal(result, 0);
	assert.equal(probe.peak(), 3);
	assert.equal(probe.agents().length, 8);
});

test('a budget that would pass stops the runs: they are skipped in the eval, budget in the campaign', async () => {
	const out = join(root, 'out-budget');
	// Each fake run costs 0.6 $. The first estimate is the cap of the run (1 $), then the median cost (0.6 $).
	const { result } = await quiet(() => runCampaign(argv(campaignFile('budget', { budget: { usd: 1.5 }, specs: [specFile('alpha')] }), out), spy().exec));
	assert.equal(result, 0);
	const campaign = readJson(join(campaignDirOf(out), 'campaign.json'));
	assert.deepEqual(campaign.results.map((entry: { status: string }) => entry.status), ['ok', 'ok', 'budget', 'budget']);
	assert.equal(campaign.spent, 1.2);
	const saved = readJson(join(campaignDirOf(out), 'alpha', 'eval.json'));
	assert.deepEqual(saved.runs.map((run: { status: string }) => run.status), ['ok', 'ok', 'skipped', 'skipped']);
	assert.equal(saved.configs[0].pass.n, 1);
});

test('parallel runs reserve their estimate: the spend never passes the budget', async () => {
	const out = join(root, 'out-reserve');
	const probe = spy(async (_number, options) => {
		await wait(100);
		return options;
	});
	// Estimate 1 $ per run: with 2.5 $ and 4 runs in parallel, 2 runs start.
	await quiet(() => runCampaign(argv(campaignFile('reserve', { budget: { usd: 2.5 }, concurrency: 4, specs: [specFile('alpha')] }), out), probe.exec));
	assert.equal(probe.agents().length, 2);
	const campaign = readJson(join(campaignDirOf(out), 'campaign.json'));
	assert.deepEqual(campaign.results.map((entry: { status: string }) => entry.status), ['ok', 'ok', 'budget', 'budget']);
});

test('a transient failure runs again, and the cost of every attempt counts', async () => {
	const out = join(root, 'out-retry');
	// The first agent is killed by a signal: no exit code, no cost.
	const probe = spy((number, options) => (number === 1 ? { result: { code: null, stdout: '', stderr: '', timedOut: false } } : options));
	await quiet(() => runCampaign(argv(campaignFile('retry', { retries: 1, specs: [specFile('alpha')], runs: 1 }), out), probe.exec, { backoffMs: 1 }));
	const campaign = readJson(join(campaignDirOf(out), 'campaign.json'));
	const [first, second] = campaign.results;
	assert.deepEqual([first.status, first.attempts], ['ok', 2]);
	// The killed attempt counts its cap (1 $), the second one its cost (0.6 $).
	assert.equal(first.costUsd, 1.6);
	assert.deepEqual([second.status, second.attempts, second.costUsd], ['ok', 1, 0.6]);
	assert.equal(probe.agents().length, 3);
});

test('an overloaded API is transient, and a failure of the agent is not', async () => {
	const out = join(root, 'out-retry-kinds');
	const probe = spy((number, options) =>
		number === 1 ? { result: { code: 1, stdout: '', stderr: 'API Error: 529 overloaded_error', timedOut: false } } : number === 2 ? { result: { code: 1, stdout: '', stderr: 'bad flag', timedOut: false } } : options
	);
	await quiet(() => runCampaign(argv(campaignFile('retry-kinds', { retries: 2, specs: [specFile('alpha')], runs: 1 }), out), probe.exec, { backoffMs: 1 }));
	const campaign = readJson(join(campaignDirOf(out), 'campaign.json'));
	// Run 1 failed on the overload and ran again (call 2 gets the bad flag, which stops it). Run 2 ran once.
	assert.deepEqual(campaign.results.map((entry: { status: string; attempts: number }) => [entry.status, entry.attempts]), [['error', 2], ['ok', 1]]);
});

test('a transient failure that no retry replaced is marked on its record; a failure of the agent is not', async () => {
	const out = join(root, 'out-transient-mark');
	const probe = spy((number, options) =>
		number === 1 ? { result: { code: 1, stdout: '', stderr: 'API Error: 529 overloaded_error', timedOut: false } } : number === 2 ? { result: { code: 1, stdout: '', stderr: 'bad flag', timedOut: false } } : options
	);
	await quiet(() => runCampaign(argv(campaignFile('transient-mark', { specs: [specFile('alpha')], runs: 2 }), out), probe.exec, { backoffMs: 1 }));
	const runs = readJson(join(campaignDirOf(out), 'alpha', 'eval.json')).runs as { status: string; transient?: true }[];
	const failed = runs.filter((run) => run.status === 'error');
	assert.deepEqual(failed.map((run) => run.transient ?? false).sort(), [false, true]);
	assert.ok(runs.filter((run) => run.status === 'ok').every((run) => run.transient === undefined));
});

test('--rerun: a transient error runs again and its record moves to replaced; a failure of the agent stays', async () => {
	const out = join(root, 'out-rerun');
	// Call 1 hits an overloaded API (transient), call 2 a bad flag (the agent fails): no retry, so both records stay.
	const first = spy((number, options) =>
		number === 1 ? { result: { code: 1, stdout: '', stderr: 'API Error: 529 overloaded_error', timedOut: false } } : number === 2 ? { result: { code: 1, stdout: '', stderr: 'bad flag', timedOut: false } } : options
	);
	// A grader, and a spec name of its own (campaignFile writes alpha.json again): the grading saves eval.json again, after the runs, and must keep `replaced`.
	const grader = { name: 'quiet', kind: 'command', command: `node -e "console.log(JSON.stringify({ findings: [] }))"`, timeoutSec: 60 };
	await quiet(() => runCampaign(argv(campaignFile('rerun', { specs: [specFile('ralpha', ['base', 'tested'], { graders: [grader] })], runs: 1 }), out), first.exec, { backoffMs: 1 }));
	const dir = campaignDirOf(out);
	const before = readJson(join(dir, 'ralpha', 'eval.json')).runs as { id: string; status: string; transient?: true }[];
	const outage = before.find((run) => run.transient)!;
	const broken = before.find((run) => run.status === 'error' && !run.transient)!;

	assert.equal((await quiet(() => runCampaign(['--rerun', '--claude', FAKE, '--out', out], spy().exec))).result, 2);
	const plan = await quiet(() => runCampaign(['--resume', dir, '--rerun', '--dry-run', '--json', '--claude', FAKE, '--out', out], spy().exec));
	assert.equal(JSON.parse(plan.out.trim().split('\n').at(-1)!).runs, 1);
	assert.deepEqual(readJson(join(dir, 'ralpha', 'eval.json')).runs, before, 'a dry run writes nothing');

	const second = spy();
	const resumed = await quiet(() => runCampaign(['--resume', dir, '--rerun', '--claude', FAKE, '--out', out], second.exec));
	assert.equal(resumed.result, 0, resumed.out);
	assert.equal(second.agents().length, 1);
	const after = readJson(join(dir, 'ralpha', 'eval.json'));
	assert.deepEqual(after.replaced.map((run: { id: string }) => run.id), [outage.id]);
	assert.equal(after.runs.find((run: { id: string }) => run.id === outage.id).status, 'ok');
	assert.equal(after.runs.find((run: { id: string }) => run.id === broken.id).status, 'error');
});

test('an abort: queued runs never start, running ones are killed, and campaign.json says so', async () => {
	const out = join(root, 'out-abort');
	const controller = new AbortController();
	process.env.FAKE_CLAUDE_MODE = 'sleep';
	let probe: ReturnType<typeof spy>;
	try {
		probe = spy((number, options) => {
			if (number === 2) setTimeout(() => controller.abort(), 150);
			return options;
		});
		const { result } = await quiet(() => runCampaign(argv(campaignFile('abort', { concurrency: 2 }), out), probe.exec, { signal: controller.signal }));
		assert.equal(result, 130);
	} finally {
		delete process.env.FAKE_CLAUDE_MODE;
	}
	// Two agents started. The six others never reached a clone or an exec call.
	assert.equal(probe.agents().length, 2);
	const started = new Set(probe.calls.map((call) => call.cwd).filter((cwd): cwd is string => typeof cwd === 'string' && cwd.startsWith(join(tmp, 'eval-runner'))).map((cwd) => cwd.split('/').slice(-2).join('/')));
	assert.equal(started.size, 2, [...started].join(' '));
	const campaign = readJson(join(campaignDirOf(out), 'campaign.json'));
	assert.equal(campaign.status, 'interrupted');
	assert.ok(campaign.results.every((entry: { status: string }) => entry.status === 'interrupted'));
	assert.deepEqual(campaign.results.map((entry: { attempts: number }) => entry.attempts), [1, 1, 0, 0, 0, 0, 0, 0]);
	for (const name of ['alpha', 'beta']) {
		const saved = readJson(join(campaignDirOf(out), name, 'eval.json'));
		assert.ok(saved.runs.every((run: { status: string }) => run.status === 'interrupted'));
		// No sample: an interrupted run is not in the pass rate.
		assert.equal(saved.configs[0].pass.n, 0);
	}
	assert.deepEqual(readdirSync(join(tmp, 'eval-runner')), []);
});

test('a resume runs only the missing and interrupted runs, and counts the spend of the first start', async () => {
	const out = join(root, 'out-resume');
	const controller = new AbortController();
	const file = campaignFile('resume', { specs: [specFile('alpha')] });
	// Runs 1 and 2 finish. Run 3 sleeps and is killed by the abort. Run 4 never starts.
	const first = spy((number, options) => {
		if (number === 3) {
			setTimeout(() => controller.abort(), 150);
			return { ...options, env: { ...options.env, FAKE_CLAUDE_MODE: 'sleep' } };
		}
		return options;
	});
	const { result } = await quiet(() => runCampaign(argv(file, out), first.exec, { signal: controller.signal }));
	assert.equal(result, 130);
	const dir = campaignDirOf(out);
	assert.deepEqual(readJson(join(dir, 'campaign.json')).results.map((entry: { status: string }) => entry.status), ['ok', 'ok', 'interrupted', 'interrupted']);
	const before = readJson(join(dir, 'alpha', 'eval.json')).runs.filter((run: { status: string }) => run.status === 'ok').map((run: { id: string; sessionId: string }) => [run.id, run.sessionId]);

	const second = spy();
	const resumed = await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], second.exec));
	assert.equal(resumed.result, 0, resumed.out);
	assert.deepEqual(startOrder(second.calls).map((entry) => entry.replace(/^.*\//, '')), ['base-2', 'tested-2']);
	const campaign = readJson(join(dir, 'campaign.json'));
	assert.equal(campaign.status, 'done');
	assert.deepEqual(campaign.results.map((entry: { status: string }) => entry.status), ['ok', 'ok', 'ok', 'ok']);
	assert.equal(readdirSync(join(out, 'campaigns')).filter((name) => name !== 'index.json').length, 1);
	const after = readJson(join(dir, 'alpha', 'eval.json'));
	assert.deepEqual(after.runs.filter((run: { id: string }) => before.some(([id]: [string]) => id === run.id)).map((run: { id: string; sessionId: string }) => [run.id, run.sessionId]).sort(), [...before].sort());
	assert.equal(after.configs[0].pass.n, 2);
	// 2 finished runs + 2 reruns at 0.6 $. The killed run cost nothing.
	assert.equal(campaign.spent, 2.4);
});

test('a resume refuses a directory that is no campaign', async () => {
	const { result, out } = await quiet(() => runCampaign(['--resume', root, '--claude', FAKE], spy().exec));
	assert.equal(result, 2);
	assert.match(out, /campaign\.json/);
});

const leak = (name: string) => join(repo, name);

test('a change of the source repo prints one warning per repo, names the file, and says the runs changed it', async () => {
	const out = join(root, 'out-warn-runs');
	// The first agent writes in the source repo. The per-run check stops the campaign.
	const probe = spy((number, options) => {
		if (number === 1) writeFileSync(leak('leak-runs.txt'), 'x\n');
		return options;
	});
	try {
		const { result, out: text } = await quiet(() => runCampaign(argv(campaignFile('warn-runs'), out), probe.exec));
		assert.equal(result, 1);
		assert.match(text, /changed the working tree of .*\(appeared: \?\? leak-runs\.txt\)/);
		const warnings = text.split('\n').filter((line) => line.startsWith('Warning: the working tree'));
		assert.equal(warnings.length, 1, text);
		assert.match(warnings[0], /changed during the runs\./);
		assert.match(text, /appeared:\n {2}\?\? leak-runs\.txt/);
		const note = readJson(join(campaignDirOf(out), 'alpha', 'eval.json')).runs.find((run: { status: string }) => run.status === 'error').note;
		assert.match(note, /leak-runs\.txt/);
		assert.ok(note.length <= 300);
	} finally {
		rmSync(leak('leak-runs.txt'), { force: true });
	}
});

test('a grader that writes in the source repo gives one warning for two specs of the repo, during the grading', async () => {
	const out = join(root, 'out-warn-grading');
	const grader = { name: 'leaky', kind: 'command', command: `node -e "require('node:fs').writeFileSync(process.argv[1], 'x'); console.log(JSON.stringify({ findings: [] }))" "${leak('leak-grading.txt')}"`, timeoutSec: 60, blind: true };
	const file = campaignFile('warn-grading', { specs: [specFile('galpha', ['base', 'tested'], { graders: [grader] }), specFile('gbeta', ['base', 'tested'], { graders: [grader] })], runs: 1 });
	try {
		const { result, out: text } = await quiet(() => runCampaign(argv(file, out), spy().exec));
		assert.equal(result, 0, text);
		const warnings = text.split('\n').filter((line) => line.startsWith('Warning: the working tree'));
		assert.equal(warnings.length, 1, text);
		assert.match(warnings[0], /changed during the grading\./);
		assert.match(text, /appeared:\n {2}\?\? leak-grading\.txt/);
	} finally {
		rmSync(leak('leak-grading.txt'), { force: true });
	}
});

test('the runs and the blind graders clone from the mirror, never from the source repo', async () => {
	const out = join(root, 'out-mirror');
	const grader = { name: 'mirrored', kind: 'command', command: `node -e "console.log(JSON.stringify({ findings: [] }))"`, timeoutSec: 60, blind: true };
	const file = campaignFile('mirror', { specs: [specFile('malpha', ['base', 'tested'], { graders: [grader] })], runs: 1 });
	const probe = spy();
	const { result, out: text } = await quiet(() => runCampaign(argv(file, out), probe.exec));
	assert.equal(result, 0, text);
	const mirrors = readdirSync(join(out, 'cache', 'mirrors'));
	assert.equal(mirrors.length, 1);
	const mirror = join(out, 'cache', 'mirrors', mirrors[0]);
	assert.ok(text.includes(mirror), text);
	const clones = probe.calls.filter((call) => call.command === 'git' && call.args[0] === 'fetch' && call.args.includes('--no-tags') && call.cwd !== mirror);
	// Two runs and one blind grader clone: both runs give one diff, so the second grade comes from the grade cache.
	assert.equal(clones.length, 3, JSON.stringify(clones));
	for (const call of clones) {
		assert.ok(call.args.includes(mirror), JSON.stringify(call));
		assert.ok(!call.args.includes(repo), JSON.stringify(call));
	}
});

test('a change of the source repo between two runs gives no warning and no error', async () => {
	const out = join(root, 'out-between');
	const probe = spy();
	let statuses = 0;
	// The user edits the checkout after the check of the first run, and before the baseline of the second.
	const hooked: Exec = async (command, args, options) => {
		const result = await probe.exec(command, args, options);
		if (command === 'git' && args[0] === 'status' && options?.cwd === repo && ++statuses === 2) writeFileSync(leak('between.txt'), 'x\n');
		return result;
	};
	try {
		const { result, out: text } = await quiet(() => runCampaign(argv(campaignFile('between', { specs: [specFile('alpha')], runs: 2 }), out), hooked));
		assert.equal(result, 0, text);
		assert.ok(statuses >= 4);
		assert.ok(!text.includes('Warning: the working tree'), text);
		assert.ok(!text.includes('changed the working tree'), text);
	} finally {
		rmSync(leak('between.txt'), { force: true });
	}
});

test('a resume refuses another image of the check, and starts no agent', async () => {
	const out = join(root, 'out-resume-image');
	const docker = join(import.meta.dirname, 'fixtures', 'fake-docker.mjs');
	const acceptance = { command: 'true' };
	const file = campaignFile('resume-image', { specs: [specFile('image', ['base', 'tested'], { task: { repo, prompt: 'x', timeoutSec: 60, acceptance, container: { image: 'app:1' } } })] });
	const first = await quiet(() => runCampaign([...argv(file, out), '--docker', docker], realExec));
	assert.equal(first.result, 0, first.out);
	const dir = campaignDirOf(out);
	const second = spy();
	process.env.FAKE_DOCKER_IMAGE_ID = 'sha256:other';
	try {
		const resumed = await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--docker', docker, '--out', out], second.exec));
		assert.equal(resumed.result, 2);
		assert.match(resumed.out, /image: the image app:1 changed/);
		assert.deepEqual(second.agents(), []);
	} finally {
		delete process.env.FAKE_DOCKER_IMAGE_ID;
	}
});

// A command grader that finds nothing and leaves a file per call.
const countingGrader = (name: string, extra: Record<string, unknown> = {}) => ({ name, kind: 'command', command: `printf '{"findings":[]}'`, timeoutSec: 60, ...extra });

test('graders keeps only the named graders, and an empty list runs none', async () => {
	const spec = () => specFile('picked', ['base', 'tested'], { graders: [countingGrader('one'), countingGrader('two')] });
	const gradesOf = async (name: string, graders?: string[]) => {
		const out = join(root, `out-${name}`);
		const { result, out: text } = await quiet(() => runCampaign(argv(campaignFile(name, { specs: [spec()], runs: 1, ...(graders ? { graders } : {}) }), out), realExec));
		assert.equal(result, 0, text);
		return readJson(join(campaignDirOf(out), 'picked', 'eval.json')).runs.map((run: { grades?: object }) => Object.keys(run.grades ?? {}).sort().join());
	};
	assert.deepEqual(await gradesOf('graders-all'), ['one,two', 'one,two']);
	assert.deepEqual(await gradesOf('graders-one', ['one']), ['one', 'one']);
	assert.deepEqual(await gradesOf('graders-none', []), ['', '']);
});

test('graders: a spec may lack a grader, but a name that no spec has, a duplicate and a bad type are refused', () => {
	const load = (path: string) => ({ name: basename(path), configs: [{ name: 'base' }, { name: 'tested' }], graders: path.endsWith('a') ? [countingGrader('one')] : [countingGrader('two')] }) as unknown as Spec;
	const raw = (graders: unknown) => ({ name: 'c', specs: ['a', 'b'], reference: 'base', runs: 1, budget: { usd: 5 }, graders });
	const specs = validateCampaign(raw(['one']), '/d', load).specs;
	assert.deepEqual(specs.map(({ spec }) => spec.graders?.map((grader) => grader.name)), [['one'], undefined]);
	assert.deepEqual(validateCampaign(raw([]), '/d', load).specs.map(({ spec }) => spec.graders), [undefined, undefined]);
	for (const graders of [['three'], ['one', 'one'], 'one', [1]]) assert.throws(() => validateCampaign(raw(graders), '/d', load), (error: unknown) => error instanceof SpecError && error.message.includes('campaign.graders'));
});

test('--id names the folder, and is refused when it is malformed, exists or comes with --resume', async () => {
	const out = join(root, 'out-id');
	const file = campaignFile('with-id', { specs: [specFile('alpha')], runs: 1 });
	const id = '20261130-101112-with-id';
	const first = await quiet(() => runCampaign([...argv(file, out), '--id', id], realExec));
	assert.equal(first.result, 0, first.out);
	assert.equal(readJson(join(out, 'campaigns', id, 'campaign.json')).id, id);
	for (const bad of [['--id', id], ['--id', '../x'], ['--id', '20261130-101112-A'], ['--id', '20261130-101113-x', '--resume', join(out, 'campaigns', id)]]) {
		const agents = spy();
		const { result } = await quiet(() => runCampaign([...argv(file, out), ...bad], agents.exec));
		assert.equal(result, 2, bad.join(' '));
		assert.equal(agents.agents().length, 0);
	}
});

// The launcher of the viewer plans a campaign with `--dry-run --json`. A Claude config in a container without the token
// must fail there, before the start, with the message that the page shows.
test('--dry-run --json refuses a Claude container config without the token', async () => {
	const spec = specFile('jtoken', ['base', 'box'], { configs: [{ name: 'base', model: 'sonnet' }, { name: 'box', model: 'haiku', container: true }] });
	const file = campaignFile('json-token', { specs: [spec], reference: 'base' });
	const docker = join(import.meta.dirname, 'fixtures', 'fake-docker.mjs');
	const out = join(root, 'out-json-token');
	const plan = await realExec(process.execPath, [join(import.meta.dirname, 'campaign.ts'), file, '--dry-run', '--json', '--out', out, '--docker', docker], { env: { CLAUDE_CODE_OAUTH_TOKEN: '' }, timeoutMs: 60_000 });
	assert.equal(plan.code, 2, plan.stderr);
	assert.equal(plan.stdout, '');
	assert.match(plan.stderr, /a Claude config with container: true needs CLAUDE_CODE_OAUTH_TOKEN: run claude setup-token/);
	assert.equal(existsSync(out), false);
});

test('--dry-run --json prints one line: the runs, the maximum and the cap of the graders', async () => {
	const plan = async (extra: Record<string, unknown>, spec: Record<string, unknown> = {}, args: string[] = []) => {
		const out = join(root, 'out-json');
		const { result, out: text } = await quiet(() => runCampaign([...argv(campaignFile('json-plan', { specs: [specFile('jalpha', ['base', 'tested'], spec)], ...extra }), out), '--dry-run', '--json', ...args], realExec));
		assert.equal(result, 0, text);
		assert.equal(existsSync(out), false);
		assert.equal(text.split('\n').length, 1, text);
		return JSON.parse(text);
	};
	const graders = [countingGrader('one')];
	assert.deepEqual(await plan({}, {}, ['--id', '20261130-101112-x']), { id: '20261130-101112-x', runs: 4, maxUsd: 4, gradersUsd: 0 });
	assert.equal((await plan({}, { graders })).gradersUsd, null);
	assert.equal((await plan({}, { graders, budget: { perRunUsd: 1, perEvalUsd: 6, gradersUsd: 3 } })).gradersUsd, 3);
	assert.equal((await plan({ budget: { usd: 50, gradersUsd: 2 } }, { graders })).gradersUsd, 2);
	assert.equal((await plan({ graders: [] }, { graders })).gradersUsd, 0);
	assert.equal((await plan({}, { graders }, ['--no-grade'])).gradersUsd, 0);
	assert.equal((await plan({}, { graders: [{ name: 'p', kind: 'pattern', rules: [{ name: 'r', pattern: 'x', severity: 'minor' }] }] })).gradersUsd, 0);
	assert.equal((await plan({ budget: { usd: 3 } })).maxUsd, 3);
	const alone = await quiet(() => runCampaign([...argv(campaignFile('json-alone'), join(root, 'out-json-alone')), '--json'], realExec));
	assert.equal(alone.result, 2);
});

test('a stop file ends the campaign after the current run, grades what finished, and --resume runs the rest', async () => {
	const out = join(root, 'out-stop');
	const file = campaignFile('stopped', { specs: [specFile('salpha', ['base', 'tested'], { graders: [countingGrader('one')] })] });
	const id = '20261130-101112-stopped';
	const first = spy((number, options) => {
		if (number === 2) writeFileSync(join(out, 'campaigns', id, 'stop'), '');
		return options;
	});
	const { result, out: text } = await quiet(() => runCampaign([...argv(file, out), '--id', id], first.exec));
	assert.equal(result, 130, text);
	assert.equal(first.agents().length, 2);
	const dir = join(out, 'campaigns', id);
	assert.equal(readJson(join(dir, 'campaign.json')).status, 'interrupted');
	// The run that was going when the file came finished: it was not killed.
	assert.deepEqual(readJson(join(dir, 'campaign.json')).results.map((entry: { status: string }) => entry.status), ['ok', 'ok', 'interrupted', 'interrupted']);
	const runs = readJson(join(dir, 'salpha', 'eval.json')).runs;
	assert.deepEqual(runs.map((run: { grades?: { one?: { status: string } } }) => run.grades?.one?.status), ['ok', 'ok', 'skipped', 'skipped']);

	const second = spy();
	const resumed = await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], second.exec));
	assert.equal(resumed.result, 0, resumed.out);
	assert.equal(second.agents().length, 2);
	assert.equal(existsSync(join(dir, 'stop')), false);
	assert.equal(readJson(join(dir, 'campaign.json')).status, 'done');
});

test('a stop file on the last run is a normal end', async () => {
	const out = join(root, 'out-stop-last');
	const file = campaignFile('stop-last', { specs: [specFile('alpha')], runs: 1 });
	const id = '20261130-101112-stop-last';
	const exec = spy((number, options) => {
		if (number === 2) writeFileSync(join(out, 'campaigns', id, 'stop'), '');
		return options;
	});
	assert.equal((await quiet(() => runCampaign([...argv(file, out), '--id', id], exec.exec))).result, 0);
	assert.equal(readJson(join(out, 'campaigns', id, 'campaign.json')).status, 'done');
});

test('--resume stops when a variable of the config changed, and an older campaign without saved variables resumes', async () => {
	const out = join(root, 'out-vars');
	const config = join(root, 'vars-config.json');
	const previous = process.env.SESSION_EXPLORER_CONFIG;
	process.env.SESSION_EXPLORER_CONFIG = config;
	const setVars = (vars: Record<string, string>) => writeFileSync(config, JSON.stringify({ vars }));
	try {
		setVars({ REPO: repo, UNUSED: 'a' });
		const spec = specFile('varied', ['base', 'tested'], { task: { repo: '${REPO}', prompt: 'x', timeoutSec: 60, acceptance: { command: 'true' } } });
		const file = campaignFile('vars', { specs: [spec], runs: 1 });
		const started = await quiet(() => runCampaign(argv(file, out), realExec));
		assert.equal(started.result, 0, started.out);
		const dir = campaignDirOf(out);
		assert.deepEqual(readJson(join(dir, 'campaign.json')).vars, { REPO: repo });

		// Another path to the same repository, and an unused variable.
		const link = join(root, 'repo-link');
		symlinkSync(repo, link);
		setVars({ REPO: link, UNUSED: 'b' });
		const agents = spy();
		const changed = await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], agents.exec));
		assert.equal(changed.result, 2, changed.out);
		assert.match(changed.out, /vars\.REPO changed/);
		assert.equal(agents.agents().length, 0);

		setVars({ REPO: repo, UNUSED: 'b' });
		assert.equal((await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], spy().exec))).result, 0);
		const { vars: _, ...old } = readJson(join(dir, 'campaign.json'));
		writeFileSync(join(dir, 'campaign.json'), JSON.stringify(old));
		setVars({ REPO: link });
		assert.equal((await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], spy().exec))).result, 0);
	} finally {
		if (previous === undefined) delete process.env.SESSION_EXPLORER_CONFIG;
		else process.env.SESSION_EXPLORER_CONFIG = previous;
	}
});

test('the index of the campaigns skips the folder of the launcher', async () => {
	const out = join(root, 'out-launcher');
	mkdirSync(join(out, 'campaigns', 'launcher'), { recursive: true });
	writeFileSync(join(out, 'campaigns', 'launcher', 'x.json'), '{}');
	const { result, out: text } = await quiet(() => runCampaign(argv(campaignFile('indexed', { specs: [specFile('alpha')], runs: 1 }), out), realExec));
	assert.equal(result, 0, text);
	assert.equal(readJson(join(out, 'campaigns', 'index.json')).campaigns.length, 1);
});

test('--resume keeps a stop file that came after its start, and starts no agent', async () => {
	const out = join(root, 'out-stop-resume');
	const id = '20261130-101112-stop-resume';
	const file = campaignFile('stop-resume', { specs: [specFile('alpha')] });
	const first = spy((number, options) => {
		if (number === 1) writeFileSync(join(out, 'campaigns', id, 'stop'), '');
		return options;
	});
	assert.equal((await quiet(() => runCampaign([...argv(file, out), '--id', id], first.exec))).result, 130);
	const dir = join(out, 'campaigns', id);
	const startedAt = Date.now() - 1000;
	writeFileSync(join(dir, 'stop'), '');
	const second = spy();
	assert.equal((await quiet(() => runCampaign(['--resume', dir, '--claude', FAKE, '--out', out], second.exec, { startedAt }))).result, 130);
	assert.equal(second.agents().length, 0);
});
