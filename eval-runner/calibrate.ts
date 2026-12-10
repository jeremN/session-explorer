// Measures the graders on cases with a known answer: each case is a patch, and its bugs are the answer key. No agent
// runs: the cases become the runs of an eval folder, grade.ts grades them as it grades the runs of an eval, and
// calibration.ts scores the findings. The cost is the grader calls: cases x samples x graders.
// Usage: node eval-runner/calibrate.ts <calibration.json> [--case ID]... [--out DIR] [--docker P] [--force]
//        node eval-runner/calibrate.ts <calibration.json> [--case ID]... --rescore <eval folder>
// --case keeps the named cases only: a pass on a few changed cases costs a few grader calls.
// --rescore scores the grades of an earlier pass again with the current answer key. It calls no grader: it costs nothing.
// Exit codes: 0 done, 1 a grade has the status error, 2 invalid arguments or calibration file.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const USAGE = [
	'Usage: node eval-runner/calibrate.ts <calibration.json> [--case ID]... [--out DIR] [--docker P] [--force]',
	'       node eval-runner/calibrate.ts <calibration.json> [--case ID]... --rescore <eval folder>',
	'  Grades each case patch with the graders of the file and scores the findings against the bugs of the case. It runs no agent.',
	'  --rescore scores the grades of an earlier pass again with the current answer key. It calls no grader.',
	'  --case ID keeps only the case with this id. Give it once per case.'
].join('\n');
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

// Scores the grades of an earlier pass again with the current answer key, and writes calibration-rescore.json next to
// eval.json. No grader runs. A case whose patch changed since the pass is stale: its grades are of another patch, so it
// counts in no rate. A new base of the toy repository makes every grade stale: that is an error.
export async function rescore(calibration: Calibration, evalDir: string, { exec = realExec, now = new Date() }: { exec?: Exec; now?: Date } = {}) {
	let saved: { id: string; baseSha: string; runs: RunRecord[] };
	try {
		saved = JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8'));
	} catch {
		throw new Error(`${evalDir}: no eval.json, or not valid JSON: give the folder of a calibration pass`);
	}
	const baseSha = await resolveBase(exec, calibration.task.repo, calibration.task.base);
	if (baseSha !== saved.baseSha) throw new Error(`${evalDir}: the base changed since the pass (${saved.baseSha.slice(0, 7)} then, ${baseSha.slice(0, 7)} now): run the calibration again`);
	const runs = new Map(saved.runs.map((run) => [run.id, run]));
	const same = (id: string, patch: string) => {
		const diff = join(evalDir, 'runs', id, 'diff.patch');
		return runs.has(id) && existsSync(diff) && readFileSync(diff, 'utf8') === readFileSync(patch, 'utf8');
	};
	const stale = calibration.cases.filter((entry) => !same(entry.id, entry.patch)).map((entry) => entry.id);
	const cases = calibration.cases.filter((entry) => !stale.includes(entry.id));
	const grades = (grader: string) => Object.fromEntries(cases.map((entry) => [entry.id, runs.get(entry.id)?.grades?.[grader]]));
	const scores = calibration.graders.map((grader) => scoreGrader(cases, grader.name, grades(grader.name), calibration.tolerance));
	const file = join(evalDir, 'calibration-rescore.json');
	writeFileSync(
		file,
		JSON.stringify({ schema: CALIBRATION, name: calibration.name, generatedAt: now.toISOString(), evalId: saved.id, baseSha, tolerance: calibration.tolerance, spentUsd: 0, stale, cases: cases.map(({ id, bugs }) => ({ id, bugs })), graders: scores })
	);
	return { file, stale, text: renderCalibration({ name: calibration.name, tolerance: calibration.tolerance, cases, scores, stale }) };
}

export async function main(argv: string[], exec: Exec = realExec): Promise<number> {
	let file: string | undefined;
	let out = join(import.meta.dirname, 'out', 'calibrations');
	let docker: string | undefined;
	let force = false;
	let again: string | undefined;
	let grading = false;
	const only: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (['--out', '--docker', '--force'].includes(flag)) grading = true;
		if (flag === '--case') {
			const id = argv[++index];
			if (!id) {
				console.error(`--case needs a case id\n\n${USAGE}`);
				return 2;
			}
			only.push(id);
		} else if (flag === '--rescore') again = resolve(argv[++index] ?? '');
		else if (flag === '--out') out = resolve(argv[++index] ?? '');
		else if (flag === '--docker') docker = argv[++index];
		else if (flag === '--force') force = true;
		else if (!flag.startsWith('-') && !file) file = resolve(flag);
		else {
			console.error(`${flag}: unknown option\n\n${USAGE}`);
			return 2;
		}
	}
	if (!file || (again !== undefined && grading)) {
		console.error(file ? `--rescore calls no grader: it takes no --out, --docker or --force\n\n${USAGE}` : USAGE);
		return 2;
	}
	let calibration: Calibration;
	try {
		calibration = loadCalibration(file);
	} catch (error) {
		console.error(`${(error as Error).message}\n\n${USAGE}`);
		return 2;
	}
	const unknown = only.find((id) => !calibration.cases.some((entry) => entry.id === id));
	if (unknown !== undefined) {
		console.error(`--case ${unknown}: no case has this id\n\n${USAGE}`);
		return 2;
	}
	if (only.length) calibration = { ...calibration, cases: calibration.cases.filter((entry) => only.includes(entry.id)) };
	if (again !== undefined) {
		try {
			const { file: written, text } = await rescore(calibration, again, { exec });
			console.log(`\n${text}\n\nFile: ${written}`);
			return 0;
		} catch (error) {
			console.error((error as Error).message);
			return 2;
		}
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
