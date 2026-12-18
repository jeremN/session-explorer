// Aggregates over the runs of one configuration. Pure functions, no file access.
import type { BehaviorMetrics, StepClass } from '../session-explorer/behavior.ts';
import type { Unknown } from '../readers/reader.ts';
import type { RunVerdict } from './expectations.ts';
import type { TestCount } from './testcount.ts';

// `interrupted`: a campaign stopped the run (Ctrl-C). It is no sample, like `skipped`.
export type Status = 'ok' | 'timeout' | 'budget' | 'error' | 'skipped' | 'interrupted';
export type RunMetrics = {
	// Absent when the agent gives no cost and the config no price.
	cost?: number;
	billedTokens: number;
	cacheReadShare: number;
	errors: number;
	denials: number;
	outages: number;
	verified: number;
	failed: number;
	loops: number;
	retries: number;
	subagentCost: number;
	skillLoads: number;
	skills: Record<string, number>;
	// The behavior counts (session-explorer/behavior.ts). A run of an older eval has none: `pnpm eval:metrics` adds them.
} & Partial<BehaviorMetrics>;
export const BEHAVIOR_KEYS = ['toolCalls', 'explore', 'edits', 'testRuns', 'testFailures', 'redGreenCycles', 'typeChecks', 'lintRuns', 'lintOnlyAtEnd', 'redAfterGreen', 'rereads', 'reruns', 'toolErrors', 'firstContextTokens'] as const satisfies ReadonlyArray<keyof BehaviorMetrics>;
export type RunRecord = {
	id: string;
	config: string;
	status: Status;
	sessionId?: string;
	// `tests`: what the test runner of the check counted (see testcount.ts), when the check is a test run.
	// `failed`: the names of the failing tests of a failed check, when its output names them.
	// `infra`: the check exited with task.acceptance.infraExitCode, so it failed before it judged the agent. Or its container
	// or its clone could not be made; `note` then says why.
	acceptance?: { exitCode: number | null; passed: boolean; timedOut: boolean; durationMs: number; tests?: TestCount; failed?: string[]; infra?: boolean; note?: string };
	// recheck.ts ran the check again on the saved diff: when, and the acceptance it replaced.
	rechecked?: { at: string; previous?: RunRecord['acceptance'] };
	wallSec?: number;
	cliCostUsd?: number | null;
	// The cost that hooks logged to EVAL_COST_LOG: it is in `metrics.cost` and in the spend.
	hookCostUsd?: number;
	diff?: { files: number; added: number; deleted: number };
	metrics?: RunMetrics;
	mrs?: string[];
	note?: string;
	// `transient`: the agent failed for a reason that a new run can fix (an overloaded API, a signal), and no retry
	// replaced this record. A rerun of the campaign takes it (docs/superpowers/specs/2026-12-18-rerun-failures-design.md).
	transient?: true;
	// The targets (host:port) that the network filter of a container run refused.
	blockedHosts?: string[];
	// A run reused from the cache: the eval and the run where its files are.
	cached?: { evalId: string; id: string };
	// The grade of each grader of the spec, by grader name (grade.ts).
	grades?: Record<string, Grade>;
	// The first class of each tool call, in order (session-explorer/behavior.ts). Class names only, no command text.
	steps?: StepClass[];
	// What the session of the agent does not say (readers/reader.ts), when it hides something.
	unknown?: Unknown[];
	// The verdict of each trajectory expectation, by rule name (session-explorer/expect.ts). Not part of `passed`.
	expectations?: Record<string, RunVerdict>;
};
// `sample`: the index of the sample of the command grader that gave the finding, when the grader has more than one sample.
export type Finding = { severity: string; summary: string; file?: string; line?: number; rule?: string; sample?: number };
// The summary of one sample of a command grader. A sample that the budget stopped has the status budget.
// `unknown`: the ok sample cannot judge the diff. It does not vote in the merge.
export type GradeSample = { status: 'ok' | 'error' | 'timeout' | 'budget'; findings: number; costUsd?: number; durationMs?: number; note?: string; unknown?: true };
// `id`: the blind grade id. The command grader saw it in place of the run id, so it links a grader report to the run.
// `cached`: the grade comes from the grade cache, at no cost.
// `flagged`: the verdict on the diff, set on an ok grade. With samples, `findings` holds the findings of all samples,
// and `samples` the summary of each.
// `unknown`: the reason why the grader cannot judge the diff. An ok grade with it has no flagged: it is no pass and no fail.
export type Grade = { status: 'ok' | 'error' | 'timeout' | 'budget' | 'skipped'; id?: string; findings: Finding[]; flagged?: boolean; unknown?: string; samples?: GradeSample[]; costUsd?: number; durationMs?: number; note?: string; cached?: boolean };
// Per grader: the runs with an ok grade that decides, the flagged runs among them, and their findings. A grade of an
// older version has no flagged: one finding or more flags it. `unknown`: the ok grades that cannot judge, absent at 0.
export type GradeStats = { graded: number; withFindings: number; findings: number; bySeverity: Record<string, number>; unknown?: number };
export type Spread = { n: number; median: number; min: number; max: number; values: number[] };
// Per expectation: the runs that pass it, out of the runs with a pass or fail verdict. `unknown`: the runs that cannot say.
export type ExpectationStats = { passed: number; n: number; unknown: number };
export type ConfigStats = { pass: { passed: number; n: number }; metrics: Record<string, Spread>; grades?: Record<string, GradeStats>; expectations?: Record<string, ExpectationStats> };

const round = (value: number) => Math.round(value * 10_000) / 10_000;

export function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return round(sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

export function spread(values: number[]): Spread | undefined {
	if (values.length === 0) return undefined;
	return { n: values.length, median: median(values), min: Math.min(...values), max: Math.max(...values), values };
}

// A skipped or interrupted run never finished. It is not a sample of the configuration.
const counted = (runs: RunRecord[]) => runs.filter((run) => run.status !== 'skipped' && run.status !== 'interrupted');

export function passRate(runs: RunRecord[]) {
	const started = counted(runs);
	return { passed: started.filter((run) => run.acceptance?.passed).length, n: started.length };
}

const PICK: Record<string, (run: RunRecord) => number | undefined> = {
	cost: (run) => run.metrics?.cost,
	billedTokens: (run) => run.metrics?.billedTokens,
	cacheReadShare: (run) => run.metrics?.cacheReadShare,
	wallSec: (run) => run.wallSec,
	errors: (run) => run.metrics?.errors,
	denials: (run) => run.metrics?.denials,
	outages: (run) => run.metrics?.outages,
	loops: (run) => run.metrics?.loops,
	retries: (run) => run.metrics?.retries,
	subagentCost: (run) => run.metrics?.subagentCost,
	skillLoads: (run) => run.metrics?.skillLoads,
	verified: (run) => run.metrics?.verified,
	failed: (run) => run.metrics?.failed,
	lines: (run) => (run.diff ? run.diff.added + run.diff.deleted : undefined),
	...Object.fromEntries(BEHAVIOR_KEYS.map((key) => [key, (run: RunRecord) => run.metrics?.[key]]))
};

export function aggregate(runs: RunRecord[], configs: string[]): Record<string, ConfigStats> {
	const result: Record<string, ConfigStats> = {};
	for (const name of configs) {
		const own = counted(runs.filter((run) => run.config === name));
		const metrics: Record<string, Spread> = {};
		for (const [key, pick] of Object.entries(PICK)) {
			const found = spread(own.map(pick).filter((value): value is number => value !== undefined));
			if (found) metrics[key] = found;
		}
		const grades = gradeStats(own);
		const expectations = expectationStats(own);
		result[name] = { pass: passRate(own), metrics, ...(grades ? { grades } : {}), ...(expectations ? { expectations } : {}) };
	}
	return result;
}

// Undefined when no run has a verdict, so an eval without expectations keeps its shape. A run with the status error is
// no sample: the agent or the runner failed, so its steps stop at an arbitrary point.
export function expectationStats(runs: RunRecord[]): Record<string, ExpectationStats> | undefined {
	const result: Record<string, ExpectationStats> = {};
	for (const run of runs) {
		if (run.status === 'error') continue;
		for (const [name, verdict] of Object.entries(run.expectations ?? {})) {
			const stats = (result[name] ??= { passed: 0, n: 0, unknown: 0 });
			if (verdict.pass === null) stats.unknown++;
			else {
				stats.n++;
				if (verdict.pass) stats.passed++;
			}
		}
	}
	return Object.keys(result).length ? result : undefined;
}

// The verdict of a grade on the diff: true flagged, false not flagged, undefined when the grade is not ok or cannot judge.
// A grade of an older version has no flagged: one finding or more flags it.
export function flagOf(grade: Grade | undefined): boolean | undefined {
	if (grade?.status !== 'ok' || grade.unknown !== undefined) return undefined;
	return grade.flagged ?? grade.findings.length > 0;
}

// Only an ok grade that decides is a sample. Undefined when no run has a grade, so an eval without graders keeps its shape.
export function gradeStats(runs: RunRecord[]): Record<string, GradeStats> | undefined {
	const result: Record<string, GradeStats> = {};
	for (const run of runs) {
		for (const [name, grade] of Object.entries(run.grades ?? {})) {
			const stats = (result[name] ??= { graded: 0, withFindings: 0, findings: 0, bySeverity: {} });
			if (grade.status !== 'ok') continue;
			if (grade.unknown !== undefined) {
				stats.unknown = (stats.unknown ?? 0) + 1;
				continue;
			}
			stats.graded += 1;
			if (flagOf(grade)) stats.withFindings += 1;
			stats.findings += grade.findings.length;
			for (const finding of grade.findings) stats.bySeverity[finding.severity] = (stats.bySeverity[finding.severity] ?? 0) + 1;
		}
	}
	return Object.keys(result).length ? result : undefined;
}
