import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { readQueue } from '../core/labels.ts';
import type { Label } from '../core/labels.ts';
import { LABEL_QUEUE, LABELS } from '../core/schema.ts';
import { folderAgreement, renderFolderAgreement } from './agreement.ts';
import { evalsOf, exclusion, pickQueue } from './label-queue.ts';
import type { FolderEval, QueueRun } from './label-queue.ts';

const grade = (id: string, flagged: boolean) => ({ status: 'ok', id, flagged, findings: [] });
// A run with two graders. `a` and `b`: the flagged verdict of each.
const run = (id: string, config: string, a: boolean, b: boolean, extra: Partial<QueueRun> = {}) => ({ id, config, status: 'ok', diff: { files: 1 }, grades: { a: grade(`${id}-a`, a), b: grade(`${id}-b`, b) }, ...extra });

// Two invented evals: 2 configs x 5 agreeing runs each, 2 disagreement runs, 3 runs to leave out.
const one: FolderEval = {
	path: 'one',
	ev: {
		id: 'e1',
		runs: [
			...Array.from({ length: 5 }, (_, index) => run(`x${index}`, 'x', true, true)),
			...Array.from({ length: 5 }, (_, index) => run(`y${index}`, 'y', false, false)),
			run('d1', 'x', true, false),
			run('t1', 'x', true, true, { status: 'timeout' }),
			run('n1', 'y', true, true, { diff: { files: 0 } })
		]
	}
};
const two: FolderEval = {
	path: 'two',
	ev: {
		id: 'e2',
		runs: [
			...Array.from({ length: 5 }, (_, index) => run(`x${index}`, 'x', true, true)),
			...Array.from({ length: 5 }, (_, index) => run(`y${index}`, 'y', true, true)),
			run('d2', 'y', false, true),
			{ id: 'u1', config: 'y', status: 'ok', diff: { files: 2 }, grades: { a: { status: 'error', findings: [] } } }
		]
	}
};

test('exclusion: an agent run that did not end ok, an empty diff, a run with no grader verdict', () => {
	assert.equal(exclusion(run('r', 'x', true, true)), undefined);
	assert.match(exclusion(run('r', 'x', true, true, { status: 'timeout' })) ?? '', /timeout/);
	assert.equal(exclusion(run('r', 'x', true, true, { diff: { files: 0 } })), 'empty diff');
	assert.equal(exclusion(run('r', 'x', true, true, { diff: undefined })), 'empty diff');
	assert.equal(exclusion({ id: 'r', status: 'ok', diff: { files: 1 }, grades: { a: { status: 'ok' } } }), 'no grader verdict');
});

test('pickQueue: every disagreement, a draw spread over evals and configs, the excluded runs by reason', () => {
	const picked = pickQueue([one, two], 6, 7);
	assert.equal(picked.runs.length, 6);
	assert.deepEqual(
		picked.runs.filter((entry) => entry.stratum === 'disagreement').map((entry) => `${entry.eval}/${entry.run}`).sort(),
		['one/d1', 'two/d2']
	);
	const random = picked.runs.filter((entry) => entry.stratum === 'random');
	assert.equal(random.length, 4);
	// 4 groups (2 evals x 2 configs): one run of each.
	const groups = new Set(random.map((entry) => `${entry.eval}/${entry.run[0]}`));
	assert.equal(groups.size, 4);
	assert.deepEqual(picked.excluded, { 'the agent run ended with "timeout"': 1, 'empty diff': 1, 'no grader verdict': 1 });
	assert.equal(picked.truncated, 0);
	assert.ok(!picked.runs.some((entry) => ['t1', 'n1', 'u1'].includes(entry.run)));
});

test('pickQueue: the same seed gives the same queue, another seed another draw', () => {
	assert.deepEqual(pickQueue([one, two], 10, 3), pickQueue([one, two], 10, 3));
	assert.notDeepEqual(pickQueue([one, two], 10, 3).runs, pickQueue([one, two], 10, 4).runs);
});

test('pickQueue: more disagreements than n keeps n of them and counts the rest; few runs give a short queue', () => {
	const many: FolderEval = { path: '', ev: { id: 'e', runs: Array.from({ length: 5 }, (_, index) => run(`d${index}`, 'x', true, false)) } };
	const picked = pickQueue([many], 3);
	assert.equal(picked.runs.length, 3);
	assert.equal(picked.truncated, 2);
	assert.equal(pickQueue([one], 50).runs.length, 11, 'all the runs that can be labelled');
});

test('pickQueue: the disagreement runs are not all at the head of the queue', () => {
	// With a fixed seed the order is fixed: this checks that the final order is shuffled.
	const strata = pickQueue([one, two], 10, 1).runs.map((entry) => entry.stratum);
	assert.notDeepEqual(strata.slice(0, 2), ['disagreement', 'disagreement']);
});

function campaign(): string {
	const dir = mkdtempSync(join(tmpdir(), 'label-queue-'));
	for (const { path, ev } of [one, two]) {
		mkdirSync(join(dir, path));
		writeFileSync(join(dir, path, 'eval.json'), JSON.stringify(ev));
	}
	writeFileSync(join(dir, 'campaign.json'), '{}');
	return dir;
}

test('evalsOf: an eval folder, or the eval folders of a campaign in name order', () => {
	const dir = campaign();
	assert.deepEqual(
		evalsOf(dir).map(({ path, ev }) => [path, ev.id]),
		[
			['one', 'e1'],
			['two', 'e2']
		]
	);
	assert.deepEqual(
		evalsOf(join(dir, 'two')).map(({ path }) => path),
		['']
	);
	assert.throws(() => evalsOf(mkdtempSync(join(tmpdir(), 'label-queue-empty-'))), /no eval.json/);
});

const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'agreement.ts'), ...args], { encoding: 'utf8' });

test('the command --pick writes label-queue.json once, prints the counts, and refuses to replace it', () => {
	const dir = campaign();
	const first = cli(dir, '--pick', '6', '--seed', '7');
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /6 runs to label, 2 disagreement and 4 random \(seed 7\)/);
	assert.match(first.stdout, /Left out: 1 run, empty diff/);
	assert.match(first.stdout, /one: 3 \(1 disagreement\)/);
	const queue = readQueue(dir);
	assert.equal(queue?.schema, LABEL_QUEUE);
	assert.deepEqual(queue?.runs, pickQueue([one, two], 6, 7).runs);
	const again = cli(dir, '--pick', '6');
	assert.equal(again.status, 2);
	assert.match(again.stderr, /a queue exists/);
	assert.equal(cli(dir, '--pick', '6', '--force').status, 0);
	assert.equal(cli(dir, '--pick', '0').status, 2);
	assert.equal(cli(dir, '--seed', '3').status, 2, '--seed needs --pick');
	assert.match(readFileSync(join(dir, 'label-queue.json'), 'utf8'), /"seed": 1/);
});

test('folderAgreement: a campaign sums its evals; with a queue the kappa counts the random stratum and the disagreements apart', () => {
	const dir = campaign();
	const at = '2026-12-11T10:00:00.000Z';
	const label = (evalRun: QueueRun, grader: 'a' | 'b', verdict: 'defect' | 'no-defect'): Label => ({ run: evalRun.id, grader, gradeId: `${evalRun.id}-${grader}`, level: 'run', verdict, at });
	const both = (evalRun: QueueRun, verdict: 'defect' | 'no-defect') => [label(evalRun, 'a', verdict), label(evalRun, 'b', verdict)];
	const runOf = (ev: FolderEval, id: string) => ev.ev.runs.find((item) => item.id === id) as QueueRun;
	// One: x0 flagged by both, the person agrees. d1 (a flags, b not): the person says no defect, so b is right.
	writeFileSync(join(dir, 'one', 'labels.json'), JSON.stringify({ schema: LABELS, evalId: 'e1', labels: [...both(runOf(one, 'x0'), 'defect'), ...both(runOf(one, 'd1'), 'no-defect'), ...both(runOf(one, 'y0'), 'defect')] }));
	// Two: y0 flagged by both, the person says no defect. d2 (b flags, a not): the person says defect, so b is right.
	writeFileSync(join(dir, 'two', 'labels.json'), JSON.stringify({ schema: LABELS, evalId: 'e2', labels: [...both(runOf(two, 'y0'), 'no-defect'), ...both(runOf(two, 'd2'), 'defect')] }));
	const all = folderAgreement(dir);
	assert.equal(all.queue, undefined);
	const a = all.graders.find((item) => item.grader === 'a');
	assert.deepEqual(a?.table, { both: 1, graderOnly: 2, personOnly: 2, neither: 0 }, 'all the labels of the two evals');
	writeFileSync(
		join(dir, 'label-queue.json'),
		JSON.stringify({
			schema: LABEL_QUEUE,
			createdAt: at,
			seed: 1,
			n: 4,
			excluded: {},
			truncated: 0,
			runs: [
				{ eval: 'one', run: 'd1', stratum: 'disagreement' },
				{ eval: 'one', run: 'x0', stratum: 'random' },
				{ eval: 'two', run: 'y0', stratum: 'random' },
				{ eval: 'two', run: 'd2', stratum: 'disagreement' }
			]
		})
	);
	const queued = folderAgreement(dir);
	assert.deepEqual(queued.graders.find((item) => item.grader === 'a')?.table, { both: 1, graderOnly: 1, personOnly: 0, neither: 0 }, 'the random stratum only');
	assert.deepEqual(queued.queue?.disagreement, [
		{ grader: 'a', right: 0, n: 2 },
		{ grader: 'b', right: 2, n: 2 }
	]);
	assert.equal(queued.queue?.labelled, 4);
	assert.equal(queued.queue?.outside, 1, 'y0 of one is labelled but not in the queue');
	const text = renderFolderAgreement(queued);
	assert.match(text, /Queue: 4\/4 runs labelled/);
	assert.match(text, /b: right on 2\/2 runs/);
	assert.match(text, /1 labelled run outside the queue/);
	const json = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'agreement.ts'), dir, '--json'], { encoding: 'utf8' }));
	assert.equal(json.evals, 2);
});
