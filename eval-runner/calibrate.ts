// Measures the graders on cases with a known answer: each case is a patch, and its bugs are the answer key. No agent
// runs: the cases become the runs of an eval folder, grade.ts grades them as it grades the runs of an eval, and
// calibration.ts scores the findings. The cost is the grader calls: cases x samples x graders.
// Usage: node eval-runner/calibrate.ts <calibration.json> [--out DIR] [--docker P] [--force]
// Exit codes: 0 done, 1 a grade has the status error, 2 invalid arguments or calibration file.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CALIBRATION, EVAL } from '../core/schema.ts';
import { loadCalibration, renderCalibration, scoreGrader } from './calibration.ts';
import type { Calibration } from './calibration.ts';
import { realExec } from './exec.ts';
import type { Exec } from './exec.ts';
import { resolveBase } from './git.ts';
import { gradeRuns } from './grade.ts';
import type { GradeTarget } from './grade.ts';
import type { Spec } from './spec.ts';
import type { RunRecord } from './stats.ts';

const USAGE = 'Usage: node eval-runner/calibrate.ts <calibration.json> [--out DIR] [--docker P] [--force]\n  Grades each case patch with the graders of the file and scores the findings against the bugs of the case. It runs no agent.';
// Every case is a run of this config. A blind grader never sees the name.
const CONFIG = 'calibration';

const idOf = (name: string, now = new Date()) => `${now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${name}`;

// The task of the eval folder. No agent runs, so the prompt and the acceptance check are placeholders: grade.ts reads the
// repo, the base, the setup and the container only.
const taskOf = (calibration: Calibration): Spec['task'] => ({
	...calibration.task,
	prompt: 'calibration: no agent runs',
	timeoutSec: 1,
	acceptance: { command: 'true', timeoutSec: 1 }
});

export type CalibrateOptions = { exec?: Exec; out: string; docker?: string; force?: boolean; now?: Date };

// Writes the eval folder, grades it, and writes calibration.json next to eval.json. Returns the folder and the count of
// grade errors.
export async function calibrate(calibration: Calibration, { exec = realExec, out, docker, force = false, now = new Date() }: CalibrateOptions) {
	const baseSha = await resolveBase(exec, calibration.task.repo, calibration.task.base);
	const evalId = idOf(calibration.name, now);
	const evalDir = join(out, evalId);
	const runs: RunRecord[] = calibration.cases.map((entry) => ({ id: entry.id, config: CONFIG, status: 'ok' }));
	for (const entry of calibration.cases) {
		mkdirSync(join(evalDir, 'runs', entry.id), { recursive: true });
		copyFileSync(entry.patch, join(evalDir, 'runs', entry.id, 'diff.patch'));
	}
	const spec = { name: calibration.name, dir: calibration.dir, task: taskOf(calibration), budget: { perRunUsd: 0, perEvalUsd: 0, gradersUsd: calibration.budget.gradersUsd }, runs: 1, configs: [{ name: CONFIG }], graders: calibration.graders };
	const save = (spent: number) =>
		writeFileSync(join(evalDir, 'eval.json'), JSON.stringify({ schema: EVAL, id: evalId, name: calibration.name, generatedAt: now.toISOString(), baseSha, spec, spent, configs: [{ name: CONFIG, agent: 'claude', model: null }], runs }));
	// eval.json exists before the grades, so `pnpm eval:grade` can grade the folder again after a stop.
	save(0);
	const target: GradeTarget = { evalId, evalDir, baseSha, spec, runs };
	const { errors, spentUsd } = await gradeRuns(target, { exec, docker, force });
	save(Math.round(spentUsd * 100) / 100);
	const grades = (grader: string) => Object.fromEntries(runs.map((run) => [run.id, run.grades?.[grader]]));
	const scores = calibration.graders.map((grader) => scoreGrader(calibration.cases, grader.name, grades(grader.name), calibration.tolerance));
	const report = { name: calibration.name, tolerance: calibration.tolerance, cases: calibration.cases, scores };
	writeFileSync(
		join(evalDir, 'calibration.json'),
		JSON.stringify({ schema: CALIBRATION, name: calibration.name, generatedAt: now.toISOString(), evalId, baseSha, tolerance: calibration.tolerance, spentUsd: Math.round(spentUsd * 10_000) / 10_000, cases: calibration.cases.map(({ id, bugs }) => ({ id, bugs })), graders: scores })
	);
	return { evalDir, errors, text: renderCalibration(report) };
}

export async function main(argv: string[], exec: Exec = realExec): Promise<number> {
	let file: string | undefined;
	let out = join(import.meta.dirname, 'out', 'calibrations');
	let docker: string | undefined;
	let force = false;
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (flag === '--out') out = resolve(argv[++index] ?? '');
		else if (flag === '--docker') docker = argv[++index];
		else if (flag === '--force') force = true;
		else if (!flag.startsWith('-') && !file) file = resolve(flag);
		else {
			console.error(`${flag}: unknown option\n\n${USAGE}`);
			return 2;
		}
	}
	if (!file) {
		console.error(USAGE);
		return 2;
	}
	let calibration: Calibration;
	try {
		calibration = loadCalibration(file);
	} catch (error) {
		console.error(`${(error as Error).message}\n\n${USAGE}`);
		return 2;
	}
	let result: Awaited<ReturnType<typeof calibrate>>;
	try {
		result = await calibrate(calibration, { exec, out, docker, force });
	} catch (error) {
		console.error((error as Error).message);
		return 2;
	}
	console.log(`\n${result.text}\n\nFolder: ${result.evalDir}`);
	return result.errors ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
