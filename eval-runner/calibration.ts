// A grader calibration: cases with a known answer (a patch and the bugs it seeds), and the score of a grader on them.
// Pure, except loadCalibration that reads the file. calibrate.ts runs the graders.
// Design: docs/superpowers/specs/2026-12-09-grader-calibration-design.md.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

import { parseOrThrow } from '../core/zod.ts';
import { checkSpecFolder, specParts } from './spec.ts';
import { expandVars, runnerConfig, specVars } from './vars.ts';
import type { CheckContainer, Grader } from './spec.ts';
import type { Finding, Grade } from './stats.ts';

// `line`: a line of the new file, as the grader names it. `also`: other places where a finding names the same bug, for
// example the caller in another file that the change breaks.
export type Place = { file: string; line: number };
export type Bug = Place & { note?: string; also?: Place[] };
// `bugs`: empty for a clean case, a correct change with no bug.
export type CalibrationCase = { id: string; patch: string; bugs: Bug[] };
export type CalibrationTask = { repo: string; base: string; setup?: { command: string; timeoutSec: number }; container?: CheckContainer; mirror?: false };
export type Calibration = { name: string; dir: string; task: CalibrationTask; graders: Grader[]; budget: { gradersUsd: number }; tolerance: number; cases: CalibrationCase[] };

const { object, opt, str, num, bool, slug, nonEmpty, uniqueNames, say, setupSchema, checkContainerSchema, graderSchema } = specParts;

const placeSchema = object({ file: str, line: num(1, Infinity, true) });
const bugSchema = object({ file: str, line: num(1, Infinity, true), note: opt(str), also: opt(z.array(placeSchema, { error: 'required array of { file, line }' })) }).transform(
	({ file, line, note, also }): Bug => ({ file, line, ...(note == null ? {} : { note }), ...(also?.length ? { also } : {}) })
);
const caseSchema = object({ id: slug, patch: str, bugs: z.array(bugSchema, { error: 'required array: [] for a clean case' }) });

const calibrationSchema = (dir: string) =>
	object({
		name: slug,
		task: object({ repo: str, base: opt(str), setup: opt(setupSchema), container: opt(checkContainerSchema), mirror: opt(bool) }),
		graders: nonEmpty(graderSchema, 'required non-empty array').superRefine(uniqueNames((name) => `duplicate name "${name}"`)),
		budget: object({ gradersUsd: num(0.000001) }),
		tolerance: opt(num(0, 50, true)),
		cases: nonEmpty(caseSchema, 'required non-empty array').superRefine((entries, context) => {
			const seen = new Set<string>();
			entries.forEach((entry, index) => {
				if (seen.has(entry.id)) say(context, [index, 'id'], `duplicate id "${entry.id}"`);
				seen.add(entry.id);
			});
		})
	})
		.superRefine((raw, context) => {
			raw.graders.forEach((grader, index) => {
				if (grader.kind === 'command' && grader.container && !raw.task.container) say(context, ['graders', index, 'container'], 'needs calibration.task.container');
			});
		})
		.transform(
			(raw): Calibration => ({
				name: raw.name,
				dir,
				task: {
					repo: resolve(dir, raw.task.repo),
					base: raw.task.base ?? 'HEAD',
					...(raw.task.setup ? { setup: raw.task.setup } : {}),
					...(raw.task.container ? { container: raw.task.container } : {}),
					...(raw.task.mirror === false ? { mirror: false as const } : {})
				},
				graders: raw.graders,
				budget: { gradersUsd: raw.budget.gradersUsd },
				tolerance: raw.tolerance ?? 3,
				cases: raw.cases.map((entry) => ({ id: entry.id, patch: resolve(dir, entry.patch), bugs: entry.bugs }))
			})
		);

// The check container mounts the folder of the file, as for a spec: the folder must not hold the home or the temporary folder.
export function parseCalibration(raw: unknown, dir: string): Calibration {
	const calibration = parseOrThrow(calibrationSchema(dir), raw, 'calibration');
	if (calibration.task.container) checkSpecFolder(dir, 'calibration.task.container');
	return calibration;
}

// Reads and checks the file, with the `${NAME}` variables of a spec (vars.ts): `${EVAL_RUNNER}` names the graders.
// Each patch must exist: a missing one would only show as a grade error, after a cost.
export function loadCalibration(path: string): Calibration {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		throw new Error(`${path}: not valid JSON, or cannot be read`);
	}
	const calibration = parseCalibration(expandVars(raw, specVars(runnerConfig()), path), dirname(resolve(path)));
	calibration.cases.forEach((entry, index) => {
		if (!existsSync(entry.patch)) throw new Error(`calibration.cases[${index}].patch: cannot read ${entry.patch}`);
	});
	return calibration;
}

// A grader can name a path with a prefix of the diff (a/, b/) or of the folder (./).
const pathOf = (file: string) => file.replace(/^(\.\/|[ab]\/)/, '');

const near = (finding: Finding, place: Place, tolerance: number) => finding.file !== undefined && typeof finding.line === 'number' && pathOf(finding.file) === pathOf(place.file) && Math.abs(finding.line - place.line) <= tolerance;

// A finding matches a bug when it is near the bug line or near one of its `also` places.
export const matches = (finding: Finding, bug: Bug, tolerance: number) => [bug, ...(bug.also ?? [])].some((place) => near(finding, place, tolerance));

// The Wilson score interval of a share, 95 %. It stays inside [0, 1] and is fair with few samples.
export function wilson(hits: number, n: number, z = 1.959964): [number, number] {
	if (n === 0) return [0, 1];
	const share = hits / n;
	const denominator = 1 + (z * z) / n;
	const centre = (share + (z * z) / (2 * n)) / denominator;
	const half = (z * Math.sqrt((share * (1 - share)) / n + (z * z) / (4 * n * n))) / denominator;
	const round = (value: number) => Math.round(value * 10_000) / 10_000;
	return [round(Math.max(0, centre - half)), round(Math.min(1, centre + half))];
}

export type Rate = { hits: number; n: number; low: number; high: number };
// `found` and `missed`: indexes in the bugs of the case. `falseFindings`: the findings that match no bug, a mean over the
// ok samples. A case whose grade is not ok gets no count. `unknown`: the reason why the grader cannot judge the case. Its
// bugs count as missed, and a clean case with it counts in no clean rate.
export type CaseScore = { id: string; status: Grade['status'] | 'missing'; found: number[]; missed: number[]; falseFindings: number; flagged?: boolean; unknown?: string; note?: string };
// `foundAs`: the severity of the finding that found each bug. `ungraded`: the cases with no ok grade. `unknown`: the
// cases that the grader cannot judge, absent when there is none.
export type GraderScore = { grader: string; recall: Rate; falsePerCase: number; clean: Rate; foundAs: Record<string, number>; ungraded: string[]; unknown?: string[]; cases: CaseScore[] };

const rateOf = (hits: number, n: number): Rate => {
	const [low, high] = wilson(hits, n);
	return { hits, n, low, high };
};

// The ok samples of a grade. One sample has no `samples` and its findings have no `sample`.
function okSamples(grade: Grade): number[] {
	if (!grade.samples) return [0];
	return grade.samples.flatMap((sample, index) => (sample.status === 'ok' ? [index] : []));
}

function scoreCase(entry: CalibrationCase, grade: Grade | undefined, tolerance: number): { score: CaseScore; severities: string[] } {
	if (grade?.status !== 'ok') return { score: { id: entry.id, status: grade?.status ?? 'missing', found: [], missed: [], falseFindings: 0, ...(grade?.note ? { note: grade.note } : {}) }, severities: [] };
	const samples = okSamples(grade);
	const of = (sample: number) => grade.findings.filter((finding) => (finding.sample ?? 0) === sample);
	const found: number[] = [];
	const missed: number[] = [];
	const severities: string[] = [];
	entry.bugs.forEach((bug, index) => {
		const hits = samples.map((sample) => of(sample).find((finding) => matches(finding, bug, tolerance))).filter((finding) => finding !== undefined);
		// More than half of the ok samples: one sample of three is noise.
		if (hits.length * 2 > samples.length) {
			found.push(index);
			severities.push(hits[0].severity);
		} else missed.push(index);
	});
	const unmatched = samples.reduce((sum, sample) => sum + of(sample).filter((finding) => !entry.bugs.some((bug) => matches(finding, bug, tolerance))).length, 0);
	const falseFindings = samples.length ? Math.round((unmatched / samples.length) * 10_000) / 10_000 : 0;
	const verdict = grade.unknown === undefined ? { flagged: grade.flagged ?? grade.findings.length > 0 } : { unknown: grade.unknown };
	return { score: { id: entry.id, status: 'ok', found, missed, falseFindings, ...verdict }, severities };
}

export function scoreGrader(cases: CalibrationCase[], grader: string, grades: Record<string, Grade | undefined>, tolerance: number): GraderScore {
	const scored = cases.map((entry) => ({ entry, ...scoreCase(entry, grades[entry.id], tolerance) }));
	const graded = scored.filter(({ score }) => score.status === 'ok');
	const buggy = graded.filter(({ entry }) => entry.bugs.length > 0);
	const clean = graded.filter(({ entry, score }) => entry.bugs.length === 0 && score.unknown === undefined);
	const unknown = graded.filter(({ score }) => score.unknown !== undefined).map(({ entry }) => entry.id);
	const foundAs: Record<string, number> = {};
	for (const severity of graded.flatMap(({ severities }) => severities)) foundAs[severity] = (foundAs[severity] ?? 0) + 1;
	const falseTotal = graded.reduce((sum, { score }) => sum + score.falseFindings, 0);
	return {
		grader,
		recall: rateOf(
			buggy.reduce((sum, { score }) => sum + score.found.length, 0),
			buggy.reduce((sum, { entry }) => sum + entry.bugs.length, 0)
		),
		falsePerCase: graded.length ? Math.round((falseTotal / graded.length) * 10_000) / 10_000 : 0,
		clean: rateOf(clean.filter(({ score }) => score.flagged).length, clean.length),
		foundAs,
		ungraded: scored.filter(({ score }) => score.status !== 'ok').map(({ entry }) => entry.id),
		...(unknown.length ? { unknown } : {}),
		cases: scored.map(({ score }) => score)
	};
}

const percent = (value: number) => `${Math.round(value * 100)} %`;
const rateText = (rate: Rate) => `${rate.hits}/${rate.n} ${rate.n ? percent(rate.hits / rate.n) : '-'} [${percent(rate.low)}, ${percent(rate.high)}]`;
const number = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));

// `stale`: the cases of a rescore whose patch changed since the grades. They are not in `cases` and count in no rate.
export type CalibrationReport = { name: string; tolerance: number; cases: CalibrationCase[]; scores: GraderScore[]; stale?: string[] };

export function renderCalibration({ name, tolerance, cases, scores, stale = [] }: CalibrationReport): string {
	const buggy = cases.filter((entry) => entry.bugs.length > 0);
	const bugs = buggy.reduce((sum, entry) => sum + entry.bugs.length, 0);
	const lines = [`Calibration ${name}: ${cases.length} cases (${buggy.length} with ${bugs} bugs, ${cases.length - buggy.length} clean), tolerance ${tolerance} lines. Intervals are 95 % (Wilson).`];
	const width = Math.max(...cases.map((entry) => entry.id.length)) + 2;
	for (const score of scores) {
		const foundAs = Object.entries(score.foundAs).map(([severity, count]) => `${severity} ${count}`).join(', ');
		lines.push(
			'',
			`${score.grader}: recall ${rateText(score.recall)}, false findings ${number(score.falsePerCase)} per case, clean cases flagged ${rateText(score.clean)}.${foundAs ? ` Found as: ${foundAs}.` : ''}${score.ungraded.length ? ` Not graded: ${score.ungraded.join(', ')}.` : ''}${score.unknown ? ` Unknown: ${score.unknown.join(', ')}.` : ''}`
		);
		for (const entry of cases) {
			const own = score.cases.find((item) => item.id === entry.id) as CaseScore;
			const unsure = own.unknown === undefined ? '' : `unknown: ${own.unknown}, `;
			const what = own.status !== 'ok' ? `${own.status}${own.note ? `: ${own.note}` : ''}` : entry.bugs.length ? `${unsure}found ${own.found.length}/${entry.bugs.length}, false findings ${number(own.falseFindings)}` : `clean, ${unsure || `${own.flagged ? 'flagged' : 'not flagged'}, `}false findings ${number(own.falseFindings)}`;
			lines.push(`  ${entry.id.padEnd(width)}${what}`);
		}
	}
	if (stale.length) lines.push('', `Stale, not scored: ${stale.join(', ')}. The patch of each changed since the grades: run the calibration again to score it.`);
	if (bugs < 30) lines.push('', `With fewer than 30 bugs, the intervals are wide: read the recall as an order of magnitude.`);
	return lines.join('\n');
}
