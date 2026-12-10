// The agreement between a person and a grader on a real eval. The person labels the grader output in the viewer
// (labels.json, core/labels.ts). Per grader: Cohen's kappa on the runs, and the share of the findings that are real.
// Design: docs/superpowers/specs/2026-12-10-human-labels-design.md. It calls no grader: it costs nothing.
// Usage: node eval-runner/agreement.ts <eval folder> [--json]
// Exit codes: 0 done, 2 invalid arguments or an unreadable file.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { findingKey, readLabels } from '../core/labels.ts';
import type { Label } from '../core/labels.ts';
import { wilson } from './calibration.ts';
import type { Rate } from './calibration.ts';

const USAGE = ['Usage: node eval-runner/agreement.ts <eval folder> [--json]', '  Compares the labels of a person (labels.json) with the verdicts of each grader (eval.json). It calls no grader.'].join('\n');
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
type AgreementEval = { id: string; runs: { id: string; grades?: Record<string, Grade> }[] };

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

// Per grader that has a label, in name order.
export function agreement(ev: AgreementEval, labels: Label[]): GraderAgreement[] {
	const runs = new Map(ev.runs.map((run) => [run.id, run]));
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
	const json = argv.includes('--json');
	const rest = argv.filter((arg) => arg !== '--json');
	if (rest.length !== 1 || rest[0].startsWith('-')) {
		console.error(USAGE);
		return 2;
	}
	const dir = resolve(rest[0]);
	const file = join(dir, 'eval.json');
	if (!existsSync(file)) {
		console.error(`${file}: no eval.json in this folder\n\n${USAGE}`);
		return 2;
	}
	let ev: AgreementEval;
	let labels: Label[];
	try {
		ev = JSON.parse(readFileSync(file, 'utf8'));
		labels = readLabels(dir)?.labels ?? [];
	} catch (error) {
		console.error((error as Error).message);
		return 2;
	}
	const graders = agreement(ev, labels);
	console.log(json ? JSON.stringify({ evalId: ev.id, graders }, null, '\t') : renderAgreement(ev.id, graders));
	return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
