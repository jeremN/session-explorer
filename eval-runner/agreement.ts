// The agreement between a person and a grader on a real eval. The person labels the grader output in the viewer
// (labels.json, core/labels.ts). Per grader: Cohen's kappa on the runs, and the share of the findings that are real.
// Design: docs/superpowers/specs/2026-12-10-human-labels-design.md. It calls no grader: it costs nothing.
// The folder is an eval or a campaign (a folder of evals). --pick writes the work queue of the person (label-queue.json).
// Usage: node eval-runner/agreement.ts <folder> [--json] [--pick N [--seed S] [--force]]
// Exit codes: 0 done, 2 invalid arguments or an unreadable file.
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { findingKey, QUEUE_FILE, readLabels, readQueue, writeQueue } from '../core/labels.ts';
import type { Label, LabelQueue } from '../core/labels.ts';
import { LABEL_QUEUE } from '../core/schema.ts';
import { wilson } from './calibration.ts';
import type { Rate } from './calibration.ts';
import { DEFAULT_SEED, evalsOf, pickQueue } from './label-queue.ts';
import type { FolderEval } from './label-queue.ts';

const USAGE = [
	'Usage: node eval-runner/agreement.ts <eval or campaign folder> [--json] [--pick N [--seed S] [--force]]',
	'  Compares the labels of a person (labels.json) with the verdicts of each grader (eval.json). It calls no grader.',
	`  --pick N   writes ${QUEUE_FILE}: every run where two graders disagree, then a draw of the other runs, N runs in all.`,
	`  --seed S   the seed of the draw (default ${DEFAULT_SEED}). --force replaces a queue that exists.`
].join('\n');
// Below this count of labelled runs, the interval of the kappa is wide.
const FEW = 30;

// `both`: the grader flags the run and the person says it has a defect. `neither`: none of them does.
export type Table = { both: number; graderOnly: number; personOnly: number; neither: number };
// `kappa`: undefined when the chance agreement is 1 (both always say the same verdict). `low`, `high`: the 95 % interval.
export type Kappa = { n: number; observed: number; kappa?: number; low?: number; high?: number };
// `stale`: a label of an older grade or of a finding that changed. `unpaired`: a run label on a grade with no flagged
// value (an error, a timeout, a skipped run, an unknown verdict).
export type GraderAgreement = { grader: string; table: Table; kappa?: Kappa; findings: Rate; stale: number; unpaired: number };

type Grade = { status?: string; id?: string; flagged?: boolean; unknown?: string; findings: { file?: string; line?: number; sample?: number; summary: string }[] };
type AgreementEval = { id: string; runs: { id: string; config?: string; status?: string; diff?: { files: number }; grades?: Record<string, Grade> }[] };

const round = (value: number) => Math.round(value * 10_000) / 10_000;

// Cohen's kappa of a 2 x 2 table, with a 95 % interval by the normal approximation, clipped to [-1, 1].
export function cohenKappa(table: Table): Kappa | undefined {
	const n = table.both + table.graderOnly + table.personOnly + table.neither;
	if (n === 0) return undefined;
	const observed = (table.both + table.neither) / n;
	const grader = (table.both + table.graderOnly) / n;
	const person = (table.both + table.personOnly) / n;
	const chance = grader * person + (1 - grader) * (1 - person);
	if (chance >= 1) return { n, observed: round(observed) };
	const kappa = (observed - chance) / (1 - chance);
	const error = Math.sqrt((observed * (1 - observed)) / (n * (1 - chance) ** 2));
	return { n, observed: round(observed), kappa: round(kappa), low: round(Math.max(-1, kappa - 1.959964 * error)), high: round(Math.min(1, kappa + 1.959964 * error)) };
}

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.hasOwn(record, key) ? record[key] : undefined);

// Per grader that has a label, in name order. `only`: count only the labels of these runs.
export function agreement(ev: AgreementEval, all: Label[], only?: Set<string>): GraderAgreement[] {
	const runs = new Map(ev.runs.map((run) => [run.id, run]));
	const labels = only ? all.filter((label) => only.has(label.run)) : all;
	const graders = [...new Set(labels.map((label) => label.grader))].sort();
	return graders.map((name) => {
		const table: Table = { both: 0, graderOnly: 0, personOnly: 0, neither: 0 };
		let stale = 0;
		let unpaired = 0;
		let real = 0;
		let judged = 0;
		for (const label of labels.filter((item) => item.grader === name)) {
			const grade = own(runs.get(label.run)?.grades, name);
			if (!grade || (grade.id ?? '') !== label.gradeId) {
				stale++;
				continue;
			}
			if (label.level === 'finding') {
				const finding = grade.findings[label.finding];
				if (!finding || findingKey(finding) !== label.key) stale++;
				else {
					judged++;
					if (label.verdict === 'real') real++;
				}
				continue;
			}
			if (grade.status !== 'ok' || typeof grade.flagged !== 'boolean') {
				unpaired++;
				continue;
			}
			const defect = label.verdict === 'defect';
			if (grade.flagged && defect) table.both++;
			else if (grade.flagged) table.graderOnly++;
			else if (defect) table.personOnly++;
			else table.neither++;
		}
		const [low, high] = wilson(real, judged);
		const kappa = cohenKappa(table);
		return { grader: name, table, ...(kappa ? { kappa } : {}), findings: { hits: real, n: judged, low, high }, stale, unpaired };
	});
}

// The sum of the agreements of several evals, per grader: the tables and the counts add up, then the kappa and the
// interval of the real findings are computed again.
export function sumAgreements(lists: GraderAgreement[][]): GraderAgreement[] {
	const byGrader = new Map<string, GraderAgreement[]>();
	for (const item of lists.flat()) byGrader.set(item.grader, [...(byGrader.get(item.grader) ?? []), item]);
	return [...byGrader.keys()].sort().map((grader) => {
		const items = byGrader.get(grader) ?? [];
		const add = (pick: (item: GraderAgreement) => number) => items.reduce((total, item) => total + pick(item), 0);
		const table: Table = { both: add((item) => item.table.both), graderOnly: add((item) => item.table.graderOnly), personOnly: add((item) => item.table.personOnly), neither: add((item) => item.table.neither) };
		const hits = add((item) => item.findings.hits);
		const n = add((item) => item.findings.n);
		const [low, high] = wilson(hits, n);
		const kappa = cohenKappa(table);
		return { grader, table, ...(kappa ? { kappa } : {}), findings: { hits, n, low, high }, stale: add((item) => item.stale), unpaired: add((item) => item.unpaired) };
	});
}

// On the runs where the graders disagree: per grader, the runs where its verdict is the verdict of the person.
export type DisagreementScore = { grader: string; right: number; n: number };

function disagreementScores(evals: FolderEval<AgreementEval>[], labelsOf: Map<string, Label[]>, queue: LabelQueue): DisagreementScore[] {
	const scores = new Map<string, DisagreementScore>();
	for (const entry of queue.runs.filter((item) => item.stratum === 'disagreement')) {
		const run = evals.find((item) => item.path === entry.eval)?.ev.runs.find((item) => item.id === entry.run);
		for (const label of (labelsOf.get(entry.eval) ?? []).filter((item) => item.run === entry.run && item.level === 'run')) {
			const grade = own(run?.grades, label.grader);
			if (!grade || (grade.id ?? '') !== label.gradeId || grade.status !== 'ok' || typeof grade.flagged !== 'boolean') continue;
			const score = scores.get(label.grader) ?? { grader: label.grader, right: 0, n: 0 };
			score.n++;
			if (grade.flagged === (label.verdict === 'defect')) score.right++;
			scores.set(label.grader, score);
		}
	}
	return [...scores.values()].sort((a, b) => a.grader.localeCompare(b.grader));
}

// The agreement on a folder: an eval or a campaign. With a queue, the kappa counts only the "random" stratum: the
// disagreement runs are chosen on purpose, so they would lower the kappa. They are scored apart. `outside`: the labelled
// runs that are not in the queue, not counted.
export type FolderAgreement = { folder: string; evals: number; graders: GraderAgreement[]; queue?: { runs: number; labelled: number; disagreement: DisagreementScore[]; outside: number } };

export function folderAgreement(dir: string): FolderAgreement {
	const evals = evalsOf<AgreementEval>(dir);
	const labelsOf = new Map(evals.map(({ path }) => [path, readLabels(join(dir, path))?.labels ?? []]));
	const queue = readQueue(dir);
	if (!queue) return { folder: basename(dir), evals: evals.length, graders: sumAgreements(evals.map(({ path, ev }) => agreement(ev, labelsOf.get(path) ?? []))) };
	const random = (path: string) => new Set(queue.runs.filter((entry) => entry.eval === path && entry.stratum === 'random').map((entry) => entry.run));
	const graders = sumAgreements(evals.map(({ path, ev }) => agreement(ev, labelsOf.get(path) ?? [], random(path))));
	const labelledRuns = new Set(evals.flatMap(({ path }) => (labelsOf.get(path) ?? []).filter((label) => label.level === 'run').map((label) => `${path}\u0000${label.run}`)));
	const queued = new Set(queue.runs.map((entry) => `${entry.eval}\u0000${entry.run}`));
	const labelled = [...queued].filter((key) => labelledRuns.has(key)).length;
	const outside = [...labelledRuns].filter((key) => !queued.has(key)).length;
	return { folder: basename(dir), evals: evals.length, graders, queue: { runs: queue.runs.length, labelled, disagreement: disagreementScores(evals, labelsOf, queue), outside } };
}

export function renderFolderAgreement(result: FolderAgreement): string {
	const title = `${result.folder} (${plural(result.evals, 'eval')})`;
	if (!result.queue) return renderAgreement(title, result.graders);
	const { runs, labelled, disagreement, outside } = result.queue;
	const lines = [`Queue: ${labelled}/${runs} runs labelled. The kappa below counts the "random" stratum only.`, result.graders.length ? renderAgreement(title, result.graders) : `Agreement ${title}: no labelled run in the "random" stratum yet.`];
	lines.push(disagreement.length ? `\nDisagreement stratum (the graders give different verdicts):\n${disagreement.map(({ grader, right, n }) => `  ${grader}: right on ${right}/${n} runs, by the person.`).join('\n')}` : '\nDisagreement stratum: no labelled run.');
	if (outside) lines.push(`\nNot counted: ${plural(outside, 'labelled run')} outside the queue.`);
	return lines.join('\n');
}

// Writes the queue and gives the counts to print. Refuses to replace a queue that exists, unless `force`.
export function writePick(dir: string, n: number, seed: number, force: boolean, now = new Date()): string {
	if (!force && existsSync(join(dir, QUEUE_FILE))) throw new Error(`${join(dir, QUEUE_FILE)}: a queue exists. A new draw changes the runs to label: pass --force to replace it`);
	const evals = evalsOf(dir);
	const picked = pickQueue(evals, n, seed);
	const file = writeQueue(dir, { schema: LABEL_QUEUE, createdAt: now.toISOString(), seed, n, excluded: picked.excluded, truncated: picked.truncated, runs: picked.runs });
	const count = (stratum: string) => picked.runs.filter((entry) => entry.stratum === stratum).length;
	const lines = [`${file}: ${plural(picked.runs.length, 'run')} to label, ${count('disagreement')} disagreement and ${count('random')} random (seed ${seed}).`];
	if (picked.truncated) lines.push(`  ${picked.truncated} of the ${picked.disagreements} disagreement runs are left out: n is too small.`);
	for (const [reason, total] of Object.entries(picked.excluded)) lines.push(`  Left out: ${plural(total, 'run')}, ${reason}.`);
	for (const { path, ev } of evals) {
		const mine = picked.runs.filter((entry) => entry.eval === path);
		if (evals.length > 1) lines.push(`  ${path || ev.id}: ${mine.length} (${mine.filter((entry) => entry.stratum === 'disagreement').length} disagreement).`);
	}
	if (picked.runs.length < n) lines.push(`  Only ${picked.runs.length} runs can be labelled: fewer than ${n}.`);
	lines.push('Label the runs on the eval pages of the viewer (pnpm serve), in the order of the queue.');
	return lines.join('\n');
}

const percent = (value: number) => `${Math.round(value * 100)} %`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function renderAgreement(evalId: string, graders: GraderAgreement[]): string {
	if (!graders.length) return `Agreement ${evalId}: no label: label the grader output on the eval page of the viewer (pnpm serve).`;
	const lines = [`Agreement ${evalId}: the labels of a person against the verdict of each grader. Intervals are 95 %.`];
	let few = false;
	for (const { grader, table, kappa, findings, stale, unpaired } of graders) {
		const n = kappa?.n ?? 0;
		if (n < FEW) few = true;
		const value = !kappa ? 'kappa: no labelled run' : kappa.kappa === undefined ? `agreement ${percent(kappa.observed)}, kappa: no value (the grader and the person each gave one verdict only)` : `agreement ${percent(kappa.observed)}, kappa ${kappa.kappa.toFixed(2)} [${kappa.low?.toFixed(2)}, ${kappa.high?.toFixed(2)}]`;
		const real = findings.n ? `real findings ${findings.hits}/${findings.n} ${percent(findings.hits / findings.n)} [${percent(findings.low)}, ${percent(findings.high)}]` : 'no labelled finding';
		const apart = [...(stale ? [`${plural(stale, 'stale label')} (graded again)`] : []), ...(unpaired ? [`${plural(unpaired, 'run label')} on a grade with no verdict`] : [])];
		lines.push(`\n${grader}: ${plural(n, 'labelled run')}, ${value}.`);
		lines.push(`  both flag ${table.both}, grader only ${table.graderOnly}, person only ${table.personOnly}, neither ${table.neither}.`);
		lines.push(`  ${real}.`);
		if (apart.length) lines.push(`  Not counted: ${apart.join(', ')}.`);
	}
	if (few) lines.push(`\nWith fewer than ${FEW} labelled runs, the interval of the kappa is wide: read it as an order of magnitude.`);
	return lines.join('\n');
}

export function main(argv: string[]): number {
	let json = false;
	let force = false;
	let pick: number | undefined;
	let seed = DEFAULT_SEED;
	let folder: string | undefined;
	const integer = (value: string | undefined, min: number) => (value !== undefined && /^\d+$/.test(value) && Number(value) >= min ? Number(value) : undefined);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === '--json') json = true;
		else if (arg === '--force') force = true;
		else if (arg === '--pick' || arg === '--seed') {
			const value = integer(argv[++index], arg === '--pick' ? 1 : 0);
			if (value === undefined) {
				console.error(`${arg}: required integer${arg === '--pick' ? ' >= 1' : ''}\n\n${USAGE}`);
				return 2;
			}
			if (arg === '--pick') pick = value;
			else seed = value;
		} else if (!arg.startsWith('-') && folder === undefined) folder = arg;
		else {
			console.error(`${arg}: unknown option\n\n${USAGE}`);
			return 2;
		}
	}
	if (!folder || (pick === undefined && (force || argv.includes('--seed')))) {
		console.error(folder ? `--seed and --force go with --pick\n\n${USAGE}` : USAGE);
		return 2;
	}
	const dir = resolve(folder);
	try {
		if (pick !== undefined) {
			console.log(writePick(dir, pick, seed, force));
			return 0;
		}
		// One eval with no queue: the output of the first version, with the eval id.
		if (existsSync(join(dir, 'eval.json')) && !existsSync(join(dir, QUEUE_FILE))) {
			const [{ ev }] = evalsOf<AgreementEval>(dir);
			const graders = agreement(ev, readLabels(dir)?.labels ?? []);
			console.log(json ? JSON.stringify({ evalId: ev.id, graders }, null, '\t') : renderAgreement(ev.id, graders));
			return 0;
		}
		const result = folderAgreement(dir);
		console.log(json ? JSON.stringify(result, null, '\t') : renderFolderAgreement(result));
		return 0;
	} catch (error) {
		console.error(`${(error as Error).message}\n\n${USAGE}`);
		return 2;
	}
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
