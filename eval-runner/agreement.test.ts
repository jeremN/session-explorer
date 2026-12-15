import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { findingKey } from '../core/labels.ts';
import type { Label } from '../core/labels.ts';
import { LABELS } from '../core/schema.ts';
import { agreement, cohenKappa, relevance, renderAgreement, renderRelevance } from './agreement.ts';

test('cohenKappa: a known table gives the known kappa and interval', () => {
	// 50 runs: both flag 20, grader only 5, person only 10, neither 15. Observed 0.7, expected by chance 0.5.
	const kappa = cohenKappa({ both: 20, graderOnly: 5, personOnly: 10, neither: 15 });
	assert.equal(kappa?.observed, 0.7);
	assert.ok(Math.abs((kappa?.kappa ?? 0) - 0.4) < 1e-9);
	assert.ok(Math.abs((kappa?.low ?? 0) - 0.146) < 0.001, String(kappa?.low));
	assert.ok(Math.abs((kappa?.high ?? 0) - 0.654) < 0.001, String(kappa?.high));
});

test('cohenKappa: full agreement is 1, no pair and one verdict only give no kappa', () => {
	assert.equal(cohenKappa({ both: 3, graderOnly: 0, personOnly: 0, neither: 4 })?.kappa, 1);
	assert.equal(cohenKappa({ both: 0, graderOnly: 0, personOnly: 0, neither: 0 }), undefined);
	// Both always say yes: the chance agreement is 1, so the kappa has no value.
	assert.equal(cohenKappa({ both: 6, graderOnly: 0, personOnly: 0, neither: 0 })?.kappa, undefined);
});

const finding = (summary: string) => ({ severity: 'important', summary, file: 'src/a.js', line: 3, sample: 0 });
const grade = (id: string, flagged: boolean | undefined, summaries: string[] = []) => ({ status: flagged === undefined ? 'error' : 'ok', id, ...(flagged === undefined ? {} : { flagged }), findings: summaries.map(finding) });
// An invented eval of 5 runs and two graders.
const EV: Parameters<typeof agreement>[0] = {
	id: 'demo',
	runs: [
		{ id: 'r1', grades: { review: grade('g1', true, ['x', 'y']), lint: grade('l1', false) } },
		{ id: 'r2', grades: { review: grade('g2', true, ['z']) } },
		{ id: 'r3', grades: { review: grade('g3', false) } },
		{ id: 'r4', grades: { review: { status: 'ok', id: 'g4', unknown: 'the diff is empty', findings: [] } } },
		{ id: 'r5', grades: { review: grade('g5-new', false) } }
	]
};
const at = '2026-12-10T10:00:00.000Z';
const run = (id: string, grader: string, gradeId: string, verdict: 'defect' | 'no-defect'): Label => ({ run: id, grader, gradeId, level: 'run', verdict, at });
const real = (id: string, gradeId: string, index: number, summary: string, verdict: 'real' | 'false'): Label => ({ run: id, grader: 'review', gradeId, level: 'finding', finding: index, key: findingKey(finding(summary)), verdict, at });
const LABELLED = [
	run('r1', 'review', 'g1', 'defect'),
	run('r2', 'review', 'g2', 'no-defect'),
	run('r3', 'review', 'g3', 'defect'),
	run('r4', 'review', 'g4', 'defect'),
	run('r5', 'review', 'g5-old', 'no-defect'),
	run('r1', 'lint', 'l1', 'defect'),
	real('r1', 'g1', 0, 'x', 'real'),
	real('r1', 'g1', 1, 'y', 'false'),
	real('r2', 'g2', 0, 'changed', 'real')
];

test('agreement: the pairs, the stale labels, the labels with no pair, the real findings, per grader', () => {
	const [lint, review] = agreement(EV, LABELLED);
	assert.equal(review.grader, 'review');
	assert.deepEqual(review.table, { both: 1, graderOnly: 1, personOnly: 1, neither: 0 });
	assert.equal(review.stale, 2, 'r5 was graded again, the finding of r2 changed');
	assert.equal(review.unpaired, 1, 'r4 has an unknown verdict: no flagged value');
	assert.deepEqual([review.findings.hits, review.findings.n], [1, 2]);
	assert.equal(lint.grader, 'lint');
	assert.deepEqual(lint.table, { both: 0, graderOnly: 0, personOnly: 1, neither: 0 });
});

test('renderAgreement: the counts, the stale labels, and a warning when the interval is wide', () => {
	const text = renderAgreement('demo', agreement(EV, LABELLED));
	assert.match(text, /review: 3 labelled runs/);
	assert.match(text, /both flag 1, grader only 1, person only 1, neither 0/);
	assert.match(text, /real findings 1\/2/);
	assert.match(text, /2 stale labels/);
	assert.match(text, /lint: 1 labelled run\b/);
	assert.match(renderAgreement('demo', agreement(EV, [run('r1', 'review', 'g1', 'defect'), run('r2', 'review', 'g2', 'defect')])), /kappa: no value/);
	assert.match(text, /fewer than 30 labelled runs/);
});

test('the command reads the eval folder and prints the agreement, or JSON', () => {
	const dir = mkdtempSync(join(tmpdir(), 'agreement-'));
	writeFileSync(join(dir, 'eval.json'), JSON.stringify(EV));
	const cli = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, 'agreement.ts'), ...args], { encoding: 'utf8', stdio: 'pipe' });
	assert.match(cli(dir), /no label: label the grader output on the eval page of the viewer/);
	writeFileSync(join(dir, 'labels.json'), JSON.stringify({ schema: LABELS, evalId: 'demo', labels: LABELLED }));
	assert.match(cli(dir), /review: 3 labelled runs/);
	const json = JSON.parse(cli(dir, '--json'));
	assert.equal(json.graders.length, 2);
	assert.equal(json.evalId, 'demo');
});

const relevant = (id: string, gradeId: string, index: number, summary: string, verdict: 'relevant' | 'not-relevant', reason?: 'rare' | 'theoretical' | 'false' | 'off-topic'): Label => ({ run: id, grader: 'review', gradeId, level: 'finding', finding: index, key: findingKey(finding(summary)), verdict, ...(reason ? { reason } : {}), at });

test('relevance: the share of relevant findings, the reasons of the others, the run flag on complete runs only', () => {
	const labels = [relevant('r1', 'g1', 0, 'x', 'relevant'), relevant('r1', 'g1', 1, 'y', 'not-relevant', 'theoretical'), relevant('r2', 'g2', 0, 'z', 'not-relevant', 'rare')];
	const [lint, review] = relevance(EV, labels);
	assert.deepEqual([review.findings.hits, review.findings.n], [1, 3]);
	assert.deepEqual(review.reasons, { rare: 1, theoretical: 1, false: 0, 'off-topic': 0, none: 0 });
	// r1: a relevant finding, the person flags it; r2: every finding not relevant. r3 has no finding: not counted.
	assert.deepEqual(review.table, { both: 1, graderOnly: 1, personOnly: 0, neither: 0 });
	assert.equal(lint.grader, 'lint');
	assert.deepEqual(lint.table, { both: 0, graderOnly: 0, personOnly: 1, neither: 0 }, 'lint missed the relevant finding of review on r1');
	assert.equal(relevance(EV, [labels[0]]).find((item) => item.grader === 'review')?.incomplete, 2, 'r1 and r2 still have a finding to label');
});

test('relevance: a legacy "real" finding label counts as relevant, a run label does not count', () => {
	const [review] = relevance(EV, [real('r2', 'g2', 0, 'z', 'real'), run('r2', 'review', 'g2', 'no-defect')]);
	assert.deepEqual([review.findings.hits, review.findings.n], [1, 1]);
	assert.match(renderRelevance('demo', [review]), /review: relevant findings 1\/1/);
});
