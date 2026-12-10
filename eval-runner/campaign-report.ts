// The report of a campaign: each config against the reference, per spec and pooled over the specs. A pure function of
// the runs of the evals. The statistics are in inference.ts, and README.md names each method.
// Usage: node eval-runner/campaign-report.ts <evalDir>... --reference <config> [--resamples N] [--seed N] [--json] [--gate [--max-drop P]]
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { bootstrapCI, fisherExact, permutationTest, powerRuns, visibleDiff } from './inference.ts';
import type { Stat, Stratum } from './inference.ts';
import { verdictOf } from './matrix.ts';
import { flagOf, median } from './stats.ts';
import type { RunRecord } from './stats.ts';

// `spec` and `baseSha`: what the runs measured, from eval.json. Two evals of the same name that differ there get a warning.
type MeasuredSpec = { task: Record<string, unknown>; graders?: unknown; expectations?: unknown; fileExpectations?: unknown };
export type ReportEval = { name: string; runs: RunRecord[]; spec?: MeasuredSpec; baseSha?: string };
export type ReportOptions = { reference: string; resamples?: number; seed?: number };

type Pair = { config: number; reference: number };
// `power`: the runs per config that would confirm the two rates. `visible`: the smallest difference from the rate of the
// reference that the two samples can show. `infra`: the runs left out, because their check failed for an infra reason.
// `ceiling`: the reference passed every run, so the config cannot show a gain there.
// `consistency`: per side, the specs where every run passes (pass^k) and where at least one run passes (pass@k), out of
// the specs with at least 2 judged runs on both sides. Absent when no spec has them.
export type Consistency = { specs: number; every: Pair; some: Pair };
// `costPerPass`: per side, the cost of all the counted runs over the runs that pass. null: no run passes. Absent when no
// run has a cost.
export type CostPerPass = { config: number | null; reference: number | null };
export type PassStat = { config: { passed: number; n: number }; reference: { passed: number; n: number }; diff: number; p: number; ci: [number, number]; power?: number; visible?: number; infra?: Pair; ceiling?: true; consistency?: Consistency; costPerPass?: CostPerPass };
// `config` and `reference`: the median of the values. `diff`: the stratified difference of the medians.
export type MetricStat = { config: number; reference: number; n: Pair; diff: number; p: number; ci: [number, number] };
// `findings`: the mean count of findings per run, a finer signal than the share of flagged runs when the verdict of a
// spec is always yes or always no. `diff`: the stratified difference of the means.
export type CountStat = { config: number; reference: number; diff: number; p: number; ci: [number, number] };
// `unknown`: the ok grades that cannot judge the diff, per side. They stay out of `n`. Absent when there is none.
export type FlagStat = { config: { flagged: number; n: number }; reference: { flagged: number; n: number }; diff: number; p: number; ci: [number, number]; power?: number; findings?: CountStat; unknown?: Pair };
// A trajectory expectation (session-explorer/expect.ts): the runs that pass it, out of the runs with a pass or fail verdict.
export type ExpectStat = { config: { passed: number; n: number }; reference: { passed: number; n: number }; diff: number; p: number; ci: [number, number]; power?: number; ceiling?: true };
// `expectations`: absent when no run of the cell has a verdict.
export type Cell = { n: Pair; pass: PassStat; metrics: Record<string, MetricStat>; graders: Record<string, FlagStat>; expectations?: Record<string, ExpectStat> };
export type ConfigReport = { name: string; perSpec: Record<string, Cell>; pooled: Cell };
// `warnings`: absent when there is none.
export type Report = { reference: string; resamples: number; seed: number; specs: string[]; configs: ConfigReport[]; warnings?: string[] };

// The metrics of the table. A metric that no run has stays out of the cell: `turns` has no source yet.
const METRICS: { key: string; pick: (run: RunRecord) => number | undefined }[] = [
	{ key: 'cost', pick: (run) => run.metrics?.cost },
	{ key: 'turns', pick: (run) => (run.metrics as { turns?: number } | undefined)?.turns },
	{ key: 'toolCalls', pick: (run) => run.metrics?.toolCalls }
];

const RESAMPLES = 10_000;
const SEED = 20260101;

// A skipped or interrupted run is no sample.
const counted = (runs: RunRecord[]) => runs.filter((run) => run.status !== 'skipped' && run.status !== 'interrupted');
// Undefined for a grade that is not ok or cannot judge: it is no sample.
const flagged = (run: RunRecord, grader: string) => flagOf(run.grades?.[grader]);
const unsure = (runs: RunRecord[], grader: string) => runs.filter((run) => run.grades?.[grader]?.status === 'ok' && run.grades[grader].unknown !== undefined).length;
// With samples, `findings` holds the findings of all samples: the count of a run is their mean over the ok samples that
// decide. A grade that cannot judge is no sample.
const findingsOf = (run: RunRecord, grader: string) => {
	const grade = run.grades?.[grader];
	if (grade?.status !== 'ok' || grade.unknown !== undefined) return undefined;
	const ok = grade.samples ? grade.samples.filter((sample) => sample.status === 'ok' && !sample.unknown).length : 1;
	return ok === 0 ? undefined : grade.findings.length / ok;
};

// A run with the status error is no sample of an expectation: its steps stop at an arbitrary point. Unknown is none either.
const expectationOf = (run: RunRecord, name: string) => {
	const verdict = run.status === 'error' ? undefined : run.expectations?.[name];
	return verdict === undefined || verdict.pass === null ? undefined : verdict.pass ? 1 : 0;
};

// FNV-1a: the seed of a statistic follows its label, not the order of the computation.
function seedOf(base: number, label: string) {
	let hash = 2166136261;
	for (const char of label) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	return (base + hash) >>> 0;
}

// One spec: the counted runs of the config and of the reference.
type Pairing = { spec: string; config: RunRecord[]; reference: RunRecord[] };

const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
const strataOf = (pairs: Pairing[], pick: (run: RunRecord) => number | undefined): Stratum[] =>
	pairs.map((pair) => ({ a: pair.config.map(pick).filter((value): value is number => value !== undefined), b: pair.reference.map(pick).filter((value): value is number => value !== undefined) }));
const nOf = (strata: Stratum[]): Pair => ({ config: total(strata.map((stratum) => stratum.a.length)), reference: total(strata.map((stratum) => stratum.b.length)) });
const all = (strata: Stratum[], side: 'a' | 'b') => strata.flatMap((stratum) => stratum[side]);
const rate = (counts: { n: number }, hits: number) => (counts.n === 0 ? 0 : hits / counts.n);

// pass^k and pass@k per spec. One run per side says nothing about consistency, so such a spec is left out.
function consistencyOf(pairs: Pairing[]): { consistency?: Consistency } {
	const repeated = pairs.filter((pair) => pair.config.length >= 2 && pair.reference.length >= 2);
	if (!repeated.length) return {};
	const passes = (runs: RunRecord[]) => runs.filter((run) => run.acceptance?.passed).length;
	const count = (test: (runs: RunRecord[]) => boolean): Pair => ({ config: repeated.filter((pair) => test(pair.config)).length, reference: repeated.filter((pair) => test(pair.reference)).length });
	return { consistency: { specs: repeated.length, every: count((runs) => passes(runs) === runs.length), some: count((runs) => passes(runs) > 0) } };
}

// A failed run costs too: the cost of a pass holds the cost of the failures around it. An infra failure costs as well.
function costPerPassOf(pairs: Pairing[], passed: Pair): { costPerPass?: CostPerPass } {
	const costs = (side: 'config' | 'reference') => pairs.flatMap((pair) => pair[side].map((run) => run.metrics?.cost).filter((cost): cost is number => typeof cost === 'number'));
	const spent = { config: costs('config'), reference: costs('reference') };
	if (!spent.config.length && !spent.reference.length) return {};
	const per = (side: 'config' | 'reference') => (passed[side] === 0 ? null : Math.round((total(spent[side]) / passed[side]) * 10_000) / 10_000);
	return { costPerPass: { config: per('config'), reference: per('reference') } };
}

function cellOf(pairs: Pairing[], label: string, { resamples, seed }: { resamples: number; seed: number }): Cell | undefined {
	const draws = (what: string, stat: Stat) => ({ stat, resamples, seed: seedOf(seed, `${label}|${what}`) });
	// An infra failure says nothing about the agent. Its cost and its diff still do: the metrics and the grades keep the run.
	// After a timeout, or an agent that stopped partway, the run is a failure whatever the check says.
	const judged = (runs: RunRecord[]) => runs.filter((run) => !(run.acceptance?.infra && verdictOf(run) === 'out'));
	const infra = { config: 0, reference: 0 };
	for (const side of ['config', 'reference'] as const) for (const pair of pairs) infra[side] += pair[side].length - judged(pair[side]).length;
	const kept = pairs.map((pair) => ({ ...pair, config: judged(pair.config), reference: judged(pair.reference) })).filter((pair) => pair.config.length > 0 && pair.reference.length > 0);
	const passes = strataOf(kept, (run) => (run.acceptance?.passed ? 1 : 0));
	const n = nOf(passes);
	if (n.config === 0 || n.reference === 0) return undefined;
	const passed = { config: total(all(passes, 'a')), reference: total(all(passes, 'b')) };
	const ci = bootstrapCI(passes, draws('pass', 'mean'));
	const rates = { config: passed.config / n.config, reference: passed.reference / n.reference };
	const visible = visibleDiff(rates.reference, n.config, n.reference);
	const pass: PassStat = {
		config: { passed: passed.config, n: n.config },
		reference: { passed: passed.reference, n: n.reference },
		diff: ci.diff,
		p: fisherExact(passed.config, n.config - passed.config, passed.reference, n.reference - passed.reference),
		ci: [ci.low, ci.high],
		power: powerRuns(rates.config, rates.reference, { seed: seedOf(seed, `${label}|pass|power`), simulations: 1000 }),
		...(visible === undefined ? {} : { visible }),
		...(infra.config + infra.reference === 0 ? {} : { infra }),
		...(passed.reference === n.reference ? { ceiling: true as const } : {}),
		...consistencyOf(kept),
		...costPerPassOf(pairs, passed)
	};

	const metrics: Record<string, MetricStat> = {};
	for (const { key, pick } of METRICS) {
		const strata = strataOf(pairs, pick);
		const counts = nOf(strata);
		if (counts.config === 0 || counts.reference === 0) continue;
		const test = permutationTest(strata, draws(key, 'median'));
		const interval = bootstrapCI(strata, draws(key, 'median'));
		metrics[key] = { config: median(all(strata, 'a')), reference: median(all(strata, 'b')), n: counts, diff: test.diff, p: test.p, ci: [interval.low, interval.high] };
	}

	const graders: Record<string, FlagStat> = {};
	const names = [...new Set(pairs.flatMap((pair) => [...pair.config, ...pair.reference]).flatMap((run) => Object.keys(run.grades ?? {})))];
	for (const name of names) {
		const flags = strataOf(pairs, (run) => {
			const value = flagged(run, name);
			return value === undefined ? undefined : value ? 1 : 0;
		});
		const counts = nOf(flags);
		if (counts.config === 0 || counts.reference === 0) continue;
		const hits = { config: total(all(flags, 'a')), reference: total(all(flags, 'b')) };
		const interval = bootstrapCI(flags, draws(`grader ${name}`, 'mean'));
		const found = strataOf(pairs, (run) => findingsOf(run, name));
		const countTest = permutationTest(found, draws(`grader ${name}|findings`, 'mean'));
		const countInterval = bootstrapCI(found, draws(`grader ${name}|findings`, 'mean'));
		const mean = (values: number[]) => total(values) / values.length;
		const unknown = { config: unsure(pairs.flatMap((pair) => pair.config), name), reference: unsure(pairs.flatMap((pair) => pair.reference), name) };
		graders[name] = {
			config: { flagged: hits.config, n: counts.config },
			reference: { flagged: hits.reference, n: counts.reference },
			diff: interval.diff,
			p: fisherExact(hits.config, counts.config - hits.config, hits.reference, counts.reference - hits.reference),
			ci: [interval.low, interval.high],
			power: powerRuns(hits.config / counts.config, hits.reference / counts.reference, { seed: seedOf(seed, `${label}|grader ${name}|power`), simulations: 1000 }),
			findings: { config: mean(all(found, 'a')), reference: mean(all(found, 'b')), diff: countTest.diff, p: countTest.p, ci: [countInterval.low, countInterval.high] },
			...(unknown.config || unknown.reference ? { unknown } : {})
		};
	}
	const expectations: Record<string, ExpectStat> = {};
	const rules = [...new Set(pairs.flatMap((pair) => [...pair.config, ...pair.reference]).flatMap((run) => Object.keys(run.expectations ?? {})))];
	for (const name of rules) {
		const verdicts = strataOf(pairs, (run) => expectationOf(run, name));
		const counts = nOf(verdicts);
		if (counts.config === 0 || counts.reference === 0) continue;
		const hits = { config: total(all(verdicts, 'a')), reference: total(all(verdicts, 'b')) };
		const interval = bootstrapCI(verdicts, draws(`expectation ${name}`, 'mean'));
		expectations[name] = {
			config: { passed: hits.config, n: counts.config },
			reference: { passed: hits.reference, n: counts.reference },
			diff: interval.diff,
			p: fisherExact(hits.config, counts.config - hits.config, hits.reference, counts.reference - hits.reference),
			ci: [interval.low, interval.high],
			power: powerRuns(hits.config / counts.config, hits.reference / counts.reference, { seed: seedOf(seed, `${label}|expectation ${name}|power`), simulations: 1000 }),
			...(hits.reference === counts.reference ? { ceiling: true as const } : {})
		};
	}
	return { n, pass, metrics, graders, ...(Object.keys(expectations).length ? { expectations } : {}) };
}

// The fields of a spec that change what a run measures. The configs are not here: a campaign can add or remove one.
// The summary and the category are labels.
const MEASURED: { field: string; pick: (entry: ReportEval) => unknown }[] = [
	{ field: 'baseSha', pick: (entry) => entry.baseSha },
	...['prompt', 'promptFile', 'timeoutSec', 'setup', 'acceptance', 'hiddenTests', 'services', 'container'].map((key) => ({ field: `task.${key}`, pick: (entry: ReportEval) => entry.spec?.task[key] })),
	{ field: 'graders', pick: (entry) => entry.spec?.graders },
	{ field: 'expectations', pick: (entry) => [entry.spec?.expectations, entry.spec?.fileExpectations] }
];

// The fields where an eval differs from the first eval of the same name. An eval without its spec (an old caller) is no evidence.
function driftOf(first: ReportEval, entry: ReportEval) {
	if (!first.spec || !entry.spec) return [];
	return MEASURED.filter(({ pick }) => JSON.stringify(pick(first)) !== JSON.stringify(pick(entry))).map(({ field }) => field);
}

export function buildReport(evals: ReportEval[], { reference, resamples = RESAMPLES, seed = SEED }: ReportOptions): Report {
	// Two evals of the same spec (two campaigns) keep a row each: the second name gets " (2)", the third " (3)".
	const seen = new Map<string, number>();
	const firsts = new Map<string, ReportEval>();
	const warnings: string[] = [];
	evals = evals.map((entry) => {
		const count = (seen.get(entry.name) ?? 0) + 1;
		seen.set(entry.name, count);
		if (count === 1) {
			firsts.set(entry.name, entry);
			return entry;
		}
		const name = `${entry.name} (${count})`;
		const drift = driftOf(firsts.get(entry.name) as ReportEval, entry);
		if (drift.length) warnings.push(`${name} and ${entry.name} differ in ${drift.join(', ')}: they measure different things, and the pooled cell mixes them.`);
		return { ...entry, name };
	});
	const named = new Set(evals.flatMap((entry) => entry.runs.map((run) => run.config)));
	if (!named.has(reference)) throw new Error(`reference: no run of the config "${reference}"`);
	const configs: ConfigReport[] = [];
	for (const name of [...named].filter((entry) => entry !== reference)) {
		const pairs: Pairing[] = evals.map((entry) => ({ spec: entry.name, config: counted(entry.runs.filter((run) => run.config === name)), reference: counted(entry.runs.filter((run) => run.config === reference)) })).filter((pair) => pair.config.length > 0 && pair.reference.length > 0);
		const perSpec: Record<string, Cell> = {};
		for (const pair of pairs) {
			const cell = cellOf([pair], `${name}|${pair.spec}`, { resamples, seed });
			if (cell) perSpec[pair.spec] = cell;
		}
		const pooled = cellOf(pairs, `${name}|pooled`, { resamples, seed });
		if (pooled) configs.push({ name, perSpec, pooled });
	}
	return { reference, resamples, seed, specs: evals.map((entry) => entry.name), configs, ...(warnings.length ? { warnings } : {}) };
}

const signed = (value: number, digits = 2) => `${value >= 0 ? '+' : '-'}${Math.abs(value).toFixed(digits)}`;
const percent = (value: number) => `${Math.round(value * 100)} %`;
const points = (value: number) => `${value >= 0 ? '+' : '-'}${Math.round(Math.abs(value) * 100)} pts`;
const pText = (p: number) => (p < 0.001 ? 'p <0.001' : `p ${p.toFixed(3)}`);
// No power without an observed difference: the rates are equal, so no sample size is the answer.
const powerText = (power: number | undefined, diff: number) => (diff === 0 ? 'power: no observed difference' : power === undefined ? 'power: over 200 runs' : `80 % power: ${power} runs`);

// The rows where the reference passed every run: a gain cannot show there. A few runs make it weak evidence, so the line
// gives the counts.
function ceilingLine(reference: string, rows: [string, { passed: number; n: number } | undefined][]) {
	const full = rows.filter((row): row is [string, { passed: number; n: number }] => row[1] !== undefined);
	if (!full.length) return [];
	return [`    ceiling: ${reference} passed every run of ${full.map(([label, counts]) => `${label} (${counts.passed}/${counts.n})`).join(', ')}. No gain can show there.`];
}

// The text table: for each config, one line per spec and one pooled line, for the pass rate, each metric and each grader.
export function renderReport(report: Report): string {
	const lines: string[] = [`Report: each config against ${report.reference}. ${report.resamples} resamples, seed ${report.seed}. Intervals are 95 %.`];
	for (const warning of report.warnings ?? []) lines.push(`Warning: ${warning}`);
	for (const config of report.configs) {
		const rows: [string, Cell][] = [...Object.entries(config.perSpec), ['pooled', config.pooled]];
		const width = Math.max(...rows.map(([label]) => label.length)) + 2;
		lines.push('', `${config.name} vs ${report.reference} (${config.pooled.n.config} runs against ${config.pooled.n.reference}, ${Object.keys(config.perSpec).length} specs)`);
		lines.push('  pass rate');
		for (const [label, cell] of rows) {
			const { pass } = cell;
			lines.push(`    ${label.padEnd(width)}${`${pass.config.passed}/${pass.config.n}`.padStart(6)} ${percent(rate(pass.config, pass.config.passed)).padStart(6)} vs ${`${pass.reference.passed}/${pass.reference.n}`.padStart(5)} ${percent(rate(pass.reference, pass.reference.passed)).padStart(6)}   ${points(pass.diff)} [${points(pass.ci[0])}, ${points(pass.ci[1])}]  Fisher ${pText(pass.p)}  ${powerText(pass.power, pass.diff)}${pass.infra ? `  infra failures left out: ${pass.infra.config} and ${pass.infra.reference} (as failures: ${pass.config.passed}/${pass.config.n + pass.infra.config} vs ${pass.reference.passed}/${pass.reference.n + pass.infra.reference})` : ''}`);
		}
		lines.push(...ceilingLine(report.reference, rows.map(([label, cell]) => [label, cell.pass.ceiling ? cell.pass.reference : undefined])));
		const perPass = config.pooled.pass.costPerPass;
		if (perPass) {
			const money = (value: number | null) => (value === null ? 'no pass' : `${value.toFixed(value < 0.01 ? 4 : 2)} $`);
			lines.push(`    cost per passing run: ${config.name} ${money(perPass.config)}, ${report.reference} ${money(perPass.reference)}.`);
		}
		const consistency = config.pooled.pass.consistency;
		if (consistency) {
			const { specs, every, some } = consistency;
			lines.push(`    every run passes (pass^k): ${config.name} on ${every.config}/${specs} specs, ${report.reference} on ${every.reference}/${specs}. At least one passes (pass@k): ${some.config}/${specs} and ${some.reference}/${specs}.`);
		}
		const keys = [...new Set(rows.flatMap(([, cell]) => Object.keys(cell.metrics)))];
		for (const key of keys) {
			lines.push(`  ${key} (median)`);
			for (const [label, cell] of rows) {
				const metric = cell.metrics[key];
				if (!metric) continue;
				const digits = key === 'cost' ? 2 : 1;
				lines.push(`    ${label.padEnd(width)}${metric.config.toFixed(digits).padStart(7)} vs ${metric.reference.toFixed(digits).padStart(7)}   ${signed(metric.diff, digits)} [${signed(metric.ci[0], digits)}, ${signed(metric.ci[1], digits)}]  permutation ${pText(metric.p)}  n ${metric.n.config} vs ${metric.n.reference}`);
			}
		}
		const graders = [...new Set(rows.flatMap(([, cell]) => Object.keys(cell.graders)))];
		for (const name of graders) {
			lines.push(`  grader ${name}: runs with findings`);
			for (const [label, cell] of rows) {
				const grader = cell.graders[name];
				if (!grader) continue;
				lines.push(`    ${label.padEnd(width)}${`${grader.config.flagged}/${grader.config.n}`.padStart(6)} vs ${`${grader.reference.flagged}/${grader.reference.n}`.padStart(5)}   ${points(grader.diff)} [${points(grader.ci[0])}, ${points(grader.ci[1])}]  Fisher ${pText(grader.p)}  ${powerText(grader.power, grader.diff)}${grader.unknown ? `  unknown ${grader.unknown.config} vs ${grader.unknown.reference}, out of n` : ''}`);
			}
			lines.push(`  grader ${name}: findings per run (mean)`);
			for (const [label, cell] of rows) {
				const count = cell.graders[name]?.findings;
				if (!count) continue;
				lines.push(`    ${label.padEnd(width)}${count.config.toFixed(2).padStart(7)} vs ${count.reference.toFixed(2).padStart(7)}   ${signed(count.diff)} [${signed(count.ci[0])}, ${signed(count.ci[1])}]  permutation ${pText(count.p)}`);
			}
		}
		const rules = [...new Set(rows.flatMap(([, cell]) => Object.keys(cell.expectations ?? {})))];
		for (const name of rules) {
			lines.push(`  expectation ${name}: runs that pass`);
			for (const [label, cell] of rows) {
				const rule = cell.expectations?.[name];
				if (!rule) continue;
				lines.push(`    ${label.padEnd(width)}${`${rule.config.passed}/${rule.config.n}`.padStart(6)} ${percent(rate(rule.config, rule.config.passed)).padStart(6)} vs ${`${rule.reference.passed}/${rule.reference.n}`.padStart(5)} ${percent(rate(rule.reference, rule.reference.passed)).padStart(6)}   ${points(rule.diff)} [${points(rule.ci[0])}, ${points(rule.ci[1])}]  Fisher ${pText(rule.p)}  ${powerText(rule.power, rule.diff)}`);
			}
			lines.push(...ceilingLine(report.reference, rows.map(([label, cell]) => [label, cell.expectations?.[name]?.ceiling ? cell.expectations[name].reference : undefined])));
		}
	}
	return lines.join('\n');
}

// The gate of a CI job: a config fails when the whole 95 % interval of its pooled difference is below -maxDrop, for the
// pass rate or for an expectation. A drop that the interval does not confirm passes: the gate stops sure regressions only.
export type GateFailure = { config: string; measure: string; diff: number; ci: [number, number] };
export function gateOf(report: Report, maxDrop = 0): GateFailure[] {
	const failures: GateFailure[] = [];
	for (const config of report.configs) {
		const measures: [string, { diff: number; ci: [number, number] }][] = [['pass rate', config.pooled.pass], ...Object.entries(config.pooled.expectations ?? {}).map(([name, stat]): [string, ExpectStat] => [`expectation ${name}`, stat])];
		for (const [measure, stat] of measures) if (stat.ci[1] < -maxDrop) failures.push({ config: config.name, measure, diff: stat.diff, ci: stat.ci });
	}
	return failures;
}

// A gate that compared nothing is no pass: only the reference has counted runs, or every run of the other configs is
// skipped or an infra failure.
export const gateFails = (report: Report, failures: GateFailure[]) => failures.length > 0 || report.configs.length === 0;

export function renderGate(report: Report, failures: GateFailure[], maxDrop: number): string {
	const { reference } = report;
	const limit = maxDrop === 0 ? 'below 0' : `below -${Math.round(maxDrop * 100)} pts`;
	// The pooled interval mixes two measurements there: the gate repeats the warnings.
	const warnings = (report.warnings ?? []).map((warning) => `\n  Warning: ${warning}`).join('');
	if (!report.configs.length) return `Gate: fail. No config was compared against ${reference}: no other config has a counted run with a verdict.${warnings}`;
	if (!failures.length) return `Gate: pass. No config has a pooled 95 % interval ${limit} against ${reference}.${warnings}`;
	return [`Gate: fail. ${failures.length} ${failures.length === 1 ? 'measure has' : 'measures have'} a pooled 95 % interval ${limit} against ${reference}:`, ...failures.map((failure) => `  ${failure.config}, ${failure.measure}: ${points(failure.diff)} [${points(failure.ci[0])}, ${points(failure.ci[1])}]`)].join('\n') + warnings;
}

function main(argv: string[]): number {
	const dirs: string[] = [];
	let reference: string | undefined;
	let resamples: number | undefined;
	let seed: number | undefined;
	let json = false;
	let gate = false;
	let maxDrop: number | undefined;
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (flag === '--reference') reference = argv[++index];
		else if (flag === '--resamples') resamples = Number(argv[++index]);
		else if (flag === '--seed') seed = Number(argv[++index]);
		else if (flag === '--json') json = true;
		else if (flag === '--gate') gate = true;
		else if (flag === '--max-drop') maxDrop = Number(argv[++index]);
		else if (flag.startsWith('-')) return usage(`${flag}: unknown option`);
		else dirs.push(resolve(flag));
	}
	if (!dirs.length || !reference) return usage('<evalDir>... and --reference <config>: required');
	if ((resamples !== undefined && !(resamples >= 100)) || (seed !== undefined && !Number.isInteger(seed))) return usage('--resamples: integer from 100. --seed: integer');
	if (maxDrop !== undefined && (!gate || !(maxDrop >= 0 && maxDrop <= 100))) return usage('--max-drop: points from 0 to 100, with --gate');
	const evals: ReportEval[] = [];
	for (const dir of dirs) {
		try {
			const saved = JSON.parse(readFileSync(join(dir, 'eval.json'), 'utf8')) as ReportEval;
			evals.push({ name: saved.name, runs: saved.runs, ...(saved.spec ? { spec: saved.spec } : {}), ...(saved.baseSha ? { baseSha: saved.baseSha } : {}) });
		} catch {
			console.error(`${dir}: cannot read eval.json`);
			return 1;
		}
	}
	try {
		const report = buildReport(evals, { reference, resamples, seed });
		if (!gate) {
			console.log(json ? JSON.stringify(report, null, 2) : renderReport(report));
			return 0;
		}
		const drop = (maxDrop ?? 0) / 100;
		const failures = gateOf(report, drop);
		const fails = gateFails(report, failures);
		console.log(json ? JSON.stringify({ ...report, gate: { maxDrop: drop, pass: !fails, failures } }, null, 2) : `${renderReport(report)}\n\n${renderGate(report, failures, drop)}`);
		return fails ? 1 : 0;
	} catch (error) {
		console.error((error as Error).message);
		return 2;
	}
}

function usage(problem: string) {
	console.error(`${problem}\n\nUsage: node eval-runner/campaign-report.ts <evalDir>... --reference <config> [--resamples N] [--seed N] [--json] [--gate [--max-drop P]]\n  Compares each config with the reference over the evals: per eval and pooled. It runs no agent.\n  --gate: exit code 1 when a config has a pooled 95 % interval wholly below -P points (default 0) for the pass rate or an expectation.`);
	return 2;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
