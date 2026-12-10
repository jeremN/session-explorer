import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildReport, gateFails, gateOf, renderGate, renderReport } from './campaign-report.ts';
import type { ReportEval } from './campaign-report.ts';
import type { RunRecord } from './stats.ts';

const near = (actual: number, expected: number, tolerance: number) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

const run = (config: string, index: number, passed: boolean, extra: Partial<RunRecord> & { cost?: number; toolCalls?: number } = {}): RunRecord => {
	const { cost, toolCalls, ...rest } = extra;
	return {
		id: `${config}-${index}`,
		config,
		status: 'ok',
		acceptance: { exitCode: passed ? 0 : 1, passed, timedOut: false, durationMs: 1 },
		metrics: { cost, toolCalls } as RunRecord['metrics'],
		...rest
	};
};

// Three specs, six runs per config in each: the tested config passes 5, 4 and 4 of 6 (13 of 18), the reference 3, 2 and 2 (7 of 18).
const spec = (name: string, tested: number, reference: number, shift = 0): ReportEval => ({
	name,
	runs: [
		...Array.from({ length: 6 }, (_, index) => run('tested', index + 1, index < tested, { cost: 1 + shift + index * 0.01, toolCalls: 10 + shift * 10 + index })),
		...Array.from({ length: 6 }, (_, index) => run('base', index + 1, index < reference, { cost: 2 + shift + index * 0.01, toolCalls: 20 + shift * 10 + index }))
	]
});
const evals = [spec('one', 5, 3), spec('two', 4, 2, 5), spec('three', 4, 2, 10)];
const options = { reference: 'base', resamples: 1000, seed: 11 };

test('the pooled pass rate difference carries the Fisher p of the pooled counts', () => {
	const report = buildReport(evals, options);
	assert.deepEqual(report.configs.map((config) => config.name), ['tested']);
	const pooled = report.configs[0].pooled;
	assert.deepEqual([pooled.pass.config, pooled.pass.reference], [{ passed: 13, n: 18 }, { passed: 7, n: 18 }]);
	near(pooled.pass.p, 0.09, 0.01);
	near(pooled.pass.diff, 6 / 18, 1e-9);
	assert.ok(pooled.pass.ci[0] <= pooled.pass.diff && pooled.pass.diff <= pooled.pass.ci[1]);
	assert.deepEqual(pooled.n, { config: 18, reference: 18 });
});

test('each spec has its own cell, and the cost gap is clear in the pooled cell', () => {
	const report = buildReport(evals, options);
	const { perSpec, pooled } = report.configs[0];
	assert.deepEqual(Object.keys(perSpec), ['one', 'two', 'three']);
	assert.deepEqual(perSpec.one.pass.config, { passed: 5, n: 6 });
	// The cost of the tested config is 1 below the reference in every spec.
	near(pooled.metrics.cost.diff, -1, 1e-9);
	assert.ok(pooled.metrics.cost.p < 0.01, String(pooled.metrics.cost.p));
	assert.ok(pooled.metrics.cost.ci[1] < 0);
	assert.deepEqual(pooled.metrics.cost.n, { config: 18, reference: 18 });
	assert.ok(pooled.metrics.toolCalls.diff < 0);
});

test('a shift of the level between specs is no effect: the stratified p stays high when each spec shows none', () => {
	// The tested config sits low in the cheap spec and high in the dear one, and so does the reference.
	const flat: ReportEval[] = [
		{ name: 'cheap', runs: [...[1, 1.1, 0.9, 1].map((cost, index) => run('tested', index + 1, true, { cost })), ...[1, 1.1, 0.9, 1].map((cost, index) => run('base', index + 1, true, { cost }))] },
		{ name: 'dear', runs: [...[100, 110, 90, 100].map((cost, index) => run('tested', index + 1, true, { cost })), ...[100, 110, 90, 100].map((cost, index) => run('base', index + 1, true, { cost }))] }
	];
	const cell = buildReport(flat, options).configs[0].pooled;
	assert.equal(cell.metrics.cost.diff, 0);
	assert.ok(cell.metrics.cost.p > 0.9);
});

test('the same input and seed give the same report', () => {
	assert.deepEqual(buildReport(evals, options), buildReport(evals, options));
	assert.notDeepEqual(buildReport(evals, options).configs[0].pooled.metrics.cost.ci, buildReport(evals, { ...options, seed: 12 }).configs[0].pooled.metrics.cost.ci);
});

test('skipped and interrupted runs are no samples, and a run without a metric leaves it out with its n', () => {
	const data: ReportEval[] = [
		{
			name: 'one',
			runs: [run('tested', 1, true, { cost: 1, toolCalls: 5 }), run('tested', 2, false, { cost: 1.2 }), run('tested', 3, false, { status: 'interrupted' }), run('base', 1, false, { cost: 2, toolCalls: 9 }), run('base', 2, false, { status: 'skipped' })]
		}
	];
	const cell = buildReport(data, options).configs[0].pooled;
	assert.deepEqual(cell.n, { config: 2, reference: 1 });
	assert.deepEqual(cell.metrics.toolCalls.n, { config: 1, reference: 1 });
	assert.deepEqual(cell.metrics.cost.n, { config: 2, reference: 1 });
	// A metric that no run has is not in the cell.
	assert.equal(cell.metrics.turns, undefined);
});

test('grader findings per run: the mean count, with samples averaged over the ok samples, a permutation p and a CI', () => {
	const finding = { severity: 'important', summary: 'x' } as const;
	const graded = (config: string, index: number, count: number) => run(config, index, true, { cost: 1, grades: { review: { status: 'ok', findings: Array.from({ length: count }, () => finding), flagged: count > 0 } } });
	// Three samples, two ok: 4 findings over 2 ok samples is 2 per run.
	const sampled = run('tested', 9, true, { grades: { review: { status: 'ok', findings: Array.from({ length: 4 }, () => finding), flagged: true, samples: [{ status: 'ok', findings: 3 }, { status: 'ok', findings: 1 }, { status: 'error', findings: 0 }] } } });
	const data: ReportEval[] = [
		{ name: 'one', runs: [...[0, 0, 1, 1, 0, 0, 1, 0].map((count, index) => graded('tested', index + 1, count)), sampled, ...[3, 2, 4, 3, 2, 3, 3, 4, 2].map((count, index) => graded('base', index + 1, count))] }
	];
	const report = buildReport(data, options);
	const counts = report.configs[0].pooled.graders.review.findings!;
	near(counts.config, 5 / 9, 1e-9);
	near(counts.reference, 26 / 9, 1e-9);
	near(counts.diff, 5 / 9 - 26 / 9, 1e-9);
	assert.ok(counts.p < 0.01, String(counts.p));
	assert.ok(counts.ci[0] <= counts.diff && counts.diff <= counts.ci[1]);
	assert.match(renderReport(report), /grader review: findings per run \(mean\)\n {4}one +0\.56 vs +2\.89 +-2\.33 \[-3\.00, -1\.67\][^\n]*\n {4}pooled +0\.56 vs +2\.89 +-2\.33 \[/);
});

test('grader findings: the share of flagged runs, a Fisher p, and the runs for 80 % power', () => {
	const graded = (config: string, index: number, flagged: boolean) => run(config, index, true, { cost: 1, grades: { review: { status: 'ok', findings: flagged ? [{ severity: 'important', summary: 'x' }] : [], flagged } } });
	const data: ReportEval[] = [
		{ name: 'one', runs: [...Array.from({ length: 10 }, (_, index) => graded('tested', index + 1, index < 2)), ...Array.from({ length: 10 }, (_, index) => graded('base', index + 1, index < 8))] }
	];
	const cell = buildReport(data, options).configs[0].pooled;
	assert.deepEqual(cell.graders.review.config, { flagged: 2, n: 10 });
	assert.deepEqual(cell.graders.review.reference, { flagged: 8, n: 10 });
	near(cell.graders.review.p, 0.0230, 0.002);
	near(cell.graders.review.diff, -0.6, 1e-9);
	assert.ok(cell.graders.review.power! >= 5 && cell.graders.review.power! <= 14, String(cell.graders.review.power));
});

test('a grade that cannot judge is no sample of the flagged share or of the findings, and the report counts it apart', () => {
	const graded = (config: string, index: number, flagged: boolean) => run(config, index, true, { cost: 1, grades: { review: { status: 'ok', findings: flagged ? [{ severity: 'important', summary: 'x' }] : [], flagged } } });
	const unsure = (config: string, index: number) => run(config, index, true, { cost: 1, grades: { review: { status: 'ok', findings: [], unknown: 'the diff is too large to read' } } });
	const data: ReportEval[] = [{ name: 'one', runs: [graded('tested', 1, true), graded('tested', 2, false), unsure('tested', 3), unsure('tested', 4), graded('base', 1, true), graded('base', 2, true), unsure('base', 3)] }];
	const report = buildReport(data, options);
	const grader = report.configs[0].pooled.graders.review;
	assert.deepEqual(grader.config, { flagged: 1, n: 2 });
	assert.deepEqual(grader.reference, { flagged: 2, n: 2 });
	assert.deepEqual(grader.unknown, { config: 2, reference: 1 });
	// The mean count of findings leaves the unknown runs out: 1 finding over 2 runs, not over 4.
	near(grader.findings!.config, 0.5, 1e-9);
	assert.match(renderReport(report), /grader review: runs with findings\n[^\n]*unknown 2 vs 1, out of n/);
	// Without an unknown grade, the field is absent.
	const plain = buildReport([{ name: 'one', runs: [graded('tested', 1, true), graded('base', 1, false)] }], options);
	assert.equal('unknown' in plain.configs[0].pooled.graders.review, false);
});

test('the power of the pass rate difference needs more runs for a smaller gap', () => {
	const cell = buildReport(evals, options).configs[0].pooled;
	// 72 % against 39 %: a gap of 0.33 needs well over the 18 runs per config of this campaign's worth of luck.
	assert.ok(typeof cell.pass.power === 'number' && cell.pass.power > 10 && cell.pass.power < 80, String(cell.pass.power));
});

test('an unknown reference is an error, and a config absent from the reference spec leaves its cell out', () => {
	assert.throws(() => buildReport(evals, { ...options, reference: 'ghost' }), /reference/);
	const partial: ReportEval[] = [spec('one', 5, 3), { name: 'two', runs: [run('tested', 1, true, { cost: 1 })] }];
	const report = buildReport(partial, options);
	assert.deepEqual(Object.keys(report.configs[0].perSpec), ['one']);
});

test('renderReport prints one block per config with the pooled line and a line per spec', () => {
	const text = renderReport(buildReport(evals, options));
	assert.match(text, /tested vs base/);
	assert.match(text, /pooled/);
	for (const name of ['one', 'two', 'three']) assert.match(text, new RegExp(`\\b${name}\\b`));
	assert.match(text, /13\/18/);
	assert.match(text, /p 0\.09/);
	assert.match(text, /power/i);
});

test('two evals of the same spec keep a row each: the second one gets a number', () => {
	const report = buildReport([spec('one', 5, 3), spec('one', 4, 2, 5)], options);
	assert.deepEqual(Object.keys(report.configs[0].perSpec), ['one', 'one (2)']);
	assert.deepEqual(report.specs, ['one', 'one (2)']);
	assert.equal(report.configs[0].pooled.n.config, 12);
});

const infra = { acceptance: { exitCode: 3, passed: false, timedOut: false, durationMs: 1, infra: true } };

test('a run whose check failed for an infra reason is no pass-rate sample, and its cost still counts', () => {
	const broken: ReportEval = { name: 'one', runs: [run('tested', 1, true, { cost: 1 }), run('tested', 2, true, { cost: 1 }), run('tested', 3, false, { cost: 1, ...infra }), run('base', 1, true, { cost: 1 }), run('base', 2, false, { cost: 1 })] };
	const { pooled } = buildReport([broken], options).configs[0];
	assert.deepEqual(pooled.pass.config, { passed: 2, n: 2 });
	assert.deepEqual(pooled.pass.reference, { passed: 1, n: 2 });
	assert.deepEqual(pooled.n, { config: 2, reference: 2 });
	assert.deepEqual(pooled.pass.infra, { config: 1, reference: 0 });
	near(pooled.pass.diff, 0.5, 1e-9);
	assert.deepEqual(pooled.metrics.cost.n, { config: 3, reference: 2 });
	// With no infra failure, the cell has the shape of before.
	assert.ok(!('infra' in buildReport(evals, options).configs[0].pooled.pass));
});

test('a spec where one side has only infra failures leaves the pass rate of both sides', () => {
	const broken: ReportEval = { name: 'four', runs: [run('tested', 1, false, infra), run('tested', 2, false, infra), run('base', 1, true), run('base', 2, true)] };
	const { perSpec, pooled } = buildReport([...evals, broken], options).configs[0];
	assert.equal(perSpec.four, undefined);
	assert.deepEqual([pooled.pass.config, pooled.pass.reference], [{ passed: 13, n: 18 }, { passed: 7, n: 18 }]);
	assert.deepEqual(pooled.pass.infra, { config: 2, reference: 0 });
	assert.deepEqual(buildReport([broken], options).configs, []);
});

test('an infra check after a timeout, or after an agent that stopped partway, stays a failure', () => {
	const worked = { billedTokens: 10 } as RunRecord['metrics'];
	const broken: ReportEval = { name: 'one', runs: [run('tested', 1, true), run('tested', 2, false, { ...infra, status: 'timeout' }), run('tested', 3, false, { ...infra, status: 'error', metrics: worked }), run('base', 1, true)] };
	const { pass } = buildReport([broken], options).configs[0].pooled;
	assert.deepEqual(pass.config, { passed: 1, n: 3 });
	assert.ok(!('infra' in pass));
});

test('the text report gives the pass rate with the infra failures as failures too', () => {
	const broken: ReportEval = { name: 'one', runs: [run('tested', 1, true), run('tested', 2, false, infra), run('base', 1, true)] };
	assert.match(renderReport(buildReport([broken], options)), /infra failures left out: 1 and 0 \(as failures: 1\/2 vs 1\/1\)/);
});

test('expectations: the share of runs that pass a rule, a Fisher p, and error or unknown runs left out', () => {
	const verdict = (pass: boolean | null) => ({ pass, reason: 'r', origin: 'spec' as const });
	const ruled = (config: string, index: number, pass: boolean | null, status: RunRecord['status'] = 'ok') => run(config, index, true, { cost: 1, status, expectations: { tested: verdict(pass) } });
	const data: ReportEval[] = [
		{
			name: 'one',
			runs: [
				...Array.from({ length: 10 }, (_, index) => ruled('tested', index + 1, index < 8)),
				ruled('tested', 11, null),
				ruled('tested', 12, false, 'error'),
				...Array.from({ length: 10 }, (_, index) => ruled('base', index + 1, index < 2))
			]
		}
	];
	const cell = buildReport(data, options).configs[0].pooled;
	assert.deepEqual(cell.expectations!.tested.config, { passed: 8, n: 10 });
	assert.deepEqual(cell.expectations!.tested.reference, { passed: 2, n: 10 });
	near(cell.expectations!.tested.p, 0.0230, 0.002);
	near(cell.expectations!.tested.diff, 0.6, 1e-9);
	assert.match(renderReport(buildReport(data, options)), /expectation tested: runs that pass\n {4}one +8\/10 +80 % vs +2\/10 +20 % +\+60 pts/);
	// No verdict: the cell keeps its shape.
	assert.equal('expectations' in buildReport(evals, options).configs[0].pooled, false);
});

test('a spec where the reference passes every run is a ceiling: the report names it with its counts', () => {
	const report = buildReport([spec('easy', 6, 6), spec('one', 5, 3)], options);
	const cells = report.configs[0].perSpec;
	assert.equal(cells.easy.pass.ceiling, true);
	assert.equal(cells.one.pass.ceiling, undefined);
	assert.equal(report.configs[0].pooled.pass.ceiling, undefined);
	const text = renderReport(report);
	assert.match(text, /ceiling: base passed every run of easy \(6\/6\)\. No gain can show there\./);
	assert.doesNotMatch(text, /ceiling: [^\n]*\bone\b/);
});

test('no ceiling line when the reference fails a run', () => {
	assert.doesNotMatch(renderReport(buildReport(evals, options)), /ceiling/);
});

test('an expectation that the reference passes on every run is a ceiling too', () => {
	const verdict = (pass: boolean): Partial<RunRecord> => ({ expectations: { tested: { pass, reason: 'r', origin: 'spec' } } });
	const data: ReportEval[] = [{ name: 'one', runs: [...Array.from({ length: 4 }, (_, index) => run('tested', index, true, verdict(index < 2))), ...Array.from({ length: 4 }, (_, index) => run('base', index, true, verdict(true)))] }];
	const report = buildReport(data, options);
	assert.equal(report.configs[0].perSpec.one.expectations?.tested.ceiling, true);
	assert.match(renderReport(report), /expectation tested: runs that pass\n(?: {4}(?:one|pooled)[^\n]*\n){2} {4}ceiling: base passed every run of one \(4\/4\), pooled \(4\/4\)\./);
});

test('two evals of the same spec that measure different things give a warning that names the fields', () => {
	const task = { prompt: 'Fix the bug.', timeoutSec: 600, acceptance: { command: 'pnpm test', timeoutSec: 60 }, summary: 'a label' };
	const measured = (entry: ReportEval, extra: Partial<ReportEval> = {}): ReportEval => ({ ...entry, spec: { task }, baseSha: 'a'.repeat(40), ...extra });
	const same = buildReport([measured(spec('one', 5, 3)), measured(spec('one', 4, 2), { spec: { task: { ...task, summary: 'another label' } } })], options);
	assert.equal(same.warnings, undefined);
	const moved = buildReport([measured(spec('one', 5, 3)), measured(spec('one', 4, 2), { baseSha: 'b'.repeat(40), spec: { task: { ...task, acceptance: { command: 'pnpm test:all', timeoutSec: 60 } }, graders: [{ name: 'review' }] } })], options);
	assert.deepEqual(moved.warnings, ['one (2) and one differ in baseSha, task.acceptance, graders: they measure different things, and the pooled cell mixes them.']);
	assert.match(renderReport(moved), /^Report: [^\n]*\nWarning: one \(2\) and one differ in baseSha, task\.acceptance, graders/);
	// An eval without its spec is no evidence of a change.
	assert.equal(buildReport([measured(spec('one', 5, 3)), spec('one', 4, 2)], options).warnings, undefined);
});

test('consistency: the specs where every run passes (pass^k) and where one run passes (pass@k), per side', () => {
	// one: tested 6/6, base 3/6. two: tested 4/6, base 0/6. three: tested 0/6, base 6/6.
	const report = buildReport([spec('one', 6, 3), spec('two', 4, 0, 5), spec('three', 0, 6, 10)], options);
	const pooled = report.configs[0].pooled.pass;
	assert.deepEqual(pooled.consistency, { specs: 3, every: { config: 1, reference: 1 }, some: { config: 2, reference: 2 } });
	assert.deepEqual(report.configs[0].perSpec.two.pass.consistency, { specs: 1, every: { config: 0, reference: 0 }, some: { config: 1, reference: 0 } });
	assert.match(renderReport(report), /every run passes \(pass\^k\): tested on 1\/3 specs, base on 1\/3\. At least one passes \(pass@k\): 2\/3 and 2\/3\./);
});

test('consistency needs 2 runs on each side of a spec', () => {
	const single: ReportEval = { name: 'one', runs: [run('tested', 1, true), run('base', 1, false)] };
	assert.equal(buildReport([single], options).configs[0].pooled.pass.consistency, undefined);
	assert.doesNotMatch(renderReport(buildReport([single], options)), /pass\^k/);
});

test('cost per passing run: the cost of every counted run over the runs that pass, per side', () => {
	// tested: 6 runs at 1.00 to 1.05 $, 5 pass. base: 6 runs at 2.00 to 2.05 $, 3 pass.
	const report = buildReport([spec('one', 5, 3)], options);
	const perPass = report.configs[0].pooled.pass.costPerPass;
	near(perPass?.config ?? 0, 6.15 / 5, 1e-4);
	near(perPass?.reference ?? 0, 12.15 / 3, 1e-4);
	assert.match(renderReport(report), /cost per passing run: tested 1\.23 \$, base 4\.05 \$\./);
	const none = buildReport([spec('one', 5, 0)], options);
	assert.equal(none.configs[0].pooled.pass.costPerPass?.reference, null);
	assert.match(renderReport(none), /base no pass\./);
	const free: ReportEval = { name: 'one', runs: [run('tested', 1, true), run('base', 1, false)] };
	assert.equal(buildReport([free], options).configs[0].pooled.pass.costPerPass, undefined);
});

test('gate: a config fails only when its whole pooled interval is below -maxDrop', () => {
	// worse: passes 1, 1 and 1 of 6 where base passes 6, 6 and 6.
	const worse = buildReport([spec('one', 1, 6), spec('two', 1, 6, 5), spec('three', 1, 6, 10)], options);
	const failures = gateOf(worse);
	assert.deepEqual(failures.map((failure) => [failure.config, failure.measure]), [['tested', 'pass rate']]);
	assert.ok(failures[0].ci[1] < 0);
	assert.match(renderGate(worse, failures, 0), /^Gate: fail\. 1 measure has a pooled 95 % interval below 0 against base:\n {2}tested, pass rate: -83 pts \[/);
	// A drop of 83 points is inside a tolerance of 90 points.
	assert.deepEqual(gateOf(worse, 0.9), []);
	assert.equal(renderGate(buildReport(evals, options), [], 0.05), 'Gate: pass. No config has a pooled 95 % interval below -5 pts against base.');
	// A better config, and a drop that the interval does not confirm, pass.
	assert.deepEqual(gateOf(buildReport(evals, options)), []);
	assert.deepEqual(gateOf(buildReport([spec('one', 3, 4)], options)), []);
});

test('gate: an expectation with a sure drop fails the gate too', () => {
	const verdict = (pass: boolean): Partial<RunRecord> => ({ expectations: { tested: { pass, reason: 'r', origin: 'spec' } } });
	const data: ReportEval[] = [{ name: 'one', runs: [...Array.from({ length: 10 }, (_, index) => run('tested', index, true, verdict(false))), ...Array.from({ length: 10 }, (_, index) => run('base', index, true, verdict(true)))] }];
	assert.deepEqual(gateOf(buildReport(data, options)).map((failure) => failure.measure), ['expectation tested']);
});

test('gate: the command prints the verdict and exits 1 on a sure drop, 0 else, 2 on a wrong option', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gate-'));
	try {
		const write = (name: string, entry: ReportEval) => {
			mkdirSync(join(dir, name));
			writeFileSync(join(dir, name, 'eval.json'), JSON.stringify(entry));
			return join(dir, name);
		};
		const worse = [write('a', spec('one', 1, 6)), write('b', spec('two', 1, 6, 5))];
		const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'campaign-report.ts'), ...args, '--resamples', '500'], { encoding: 'utf8' });
		const failed = cli(...worse, '--reference', 'base', '--gate');
		assert.equal(failed.status, 1, failed.stderr);
		assert.match(failed.stdout, /Gate: fail\. 1 measure has/);
		const tolerated = cli(...worse, '--reference', 'base', '--gate', '--max-drop', '95');
		assert.equal(tolerated.status, 0, tolerated.stderr);
		assert.match(tolerated.stdout, /Gate: pass\. No config has a pooled 95 % interval below -95 pts against base\./);
		const json = JSON.parse(cli(...worse, '--reference', 'base', '--gate', '--json').stdout);
		assert.equal(json.gate.failures.length, 1);
		assert.equal(cli(...worse, '--reference', 'base', '--max-drop', '5').status, 2);
		assert.equal(cli(...worse, '--reference', 'base', '--gate', '--max-drop', '-1').status, 2);
		// Without --gate, a drop exits 0 as before.
		assert.equal(cli(...worse, '--reference', 'base').status, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('gate: no compared config fails the gate, and the drift warnings come with the gate line', () => {
	const onlyReference: ReportEval = { name: 'one', runs: [run('base', 1, true), run('base', 2, true), { ...run('tested', 1, true), status: 'skipped' }] };
	const empty = buildReport([onlyReference], options);
	assert.equal(empty.configs.length, 0);
	assert.equal(gateFails(empty, gateOf(empty)), true);
	assert.match(renderGate(empty, [], 0), /^Gate: fail\. No config was compared against base/);
	const task = { prompt: 'Fix the bug.', acceptance: { command: 'pnpm test', timeoutSec: 60 } };
	const drifted = buildReport([{ ...spec('one', 5, 3), spec: { task } }, { ...spec('one', 4, 2), spec: { task: { ...task, prompt: 'Another task.' } } }], options);
	assert.equal(gateFails(drifted, gateOf(drifted)), false);
	assert.match(renderGate(drifted, [], 0), /^Gate: pass\.[^\n]*\n {2}Warning: one \(2\) and one differ in task\.prompt/);
});
