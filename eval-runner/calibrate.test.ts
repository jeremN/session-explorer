import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { calibrate, main, rescore } from './calibrate.ts';
import { loadCalibration } from './calibration.ts';
import { makeToy } from './examples/make-calibration-toy.ts';

// No config file: the variables are EVAL_RUNNER only, whatever the machine has.
process.env.SESSION_EXPLORER_CONFIG = join(mkdtempSync(join(tmpdir(), 'calibrate-config-')), 'none.json');

const EXAMPLE = join(import.meta.dirname, 'examples', 'calibration');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function quiet<T>(run: () => Promise<T>) {
	const { log, error } = console;
	const lines: string[] = [];
	console.log = (line: string) => lines.push(String(line));
	console.error = (line: string) => lines.push(String(line));
	try {
		return { value: await run(), lines };
	} finally {
		Object.assign(console, { log, error });
	}
}

// The example set with the fake grader in place of the model reviews. The fake grader finds the bugs of every case but
// timeout-message, adds a wrong finding to page-size-default, and flags clean-rename.
function example() {
	const dir = mkdtempSync(join(tmpdir(), 'calibrate-'));
	cpSync(join(EXAMPLE, 'cases'), join(dir, 'cases'), { recursive: true });
	makeToy(join(dir, 'toy-repo'));
	const raw = JSON.parse(readFileSync(join(EXAMPLE, 'calibration.json'), 'utf8'));
	raw.graders = [{ name: 'fake', kind: 'command', command: 'node "${EVAL_RUNNER}/fixtures/fake-review.mjs"', timeoutSec: 60 }];
	writeFileSync(join(dir, 'calibration.json'), JSON.stringify(raw));
	const answers: Record<string, unknown[]> = {};
	for (const entry of raw.cases as { id: string; patch: string; bugs: { file: string; line: number }[] }[]) {
		const key = sha(readFileSync(join(dir, entry.patch), 'utf8'));
		const found = entry.id === 'timeout-message' ? [] : entry.bugs.map((bug) => ({ severity: 'blocking', summary: 'a bug', file: bug.file, line: bug.line + 1 }));
		const extra = entry.id === 'page-size-default' ? [{ severity: 'important', summary: 'a style note', file: 'src/page.js', line: 1 }] : entry.id === 'clean-rename' ? [{ severity: 'important', summary: 'a wrong note', file: 'src/page.js', line: 5 }] : [];
		answers[key] = [...found, ...extra];
	}
	writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers));
	return { dir, file: join(dir, 'calibration.json'), out: join(dir, 'out') };
}

test('the example set: 8 seeded bugs and 4 clean patches that apply at the base of the toy repository', () => {
	const calibration = loadCalibration(join(EXAMPLE, 'calibration.json'));
	assert.equal(calibration.cases.filter((entry) => entry.bugs.length).length, 8);
	assert.equal(calibration.cases.filter((entry) => !entry.bugs.length).length, 4);
	assert.deepEqual(calibration.graders.map((grader) => grader.name), ['review-haiku', 'review-codex']);
});

test('calibrate grades each case like a run, scores the findings, and writes calibration.json next to eval.json', async () => {
	const { file, out } = example();
	const now = new Date('2026-12-09T10:00:00Z');
	const { value: result } = await quiet(() => calibrate(loadCalibration(file), { out, now }));
	assert.equal(result.errors, 0);
	assert.equal(result.evalDir, join(out, '20261209-100000-shelf-review'));
	const saved = JSON.parse(readFileSync(join(result.evalDir, 'calibration.json'), 'utf8'));
	assert.equal(saved.schema, 'eval-runner/calibration/v1');
	const [score] = saved.graders;
	assert.deepEqual([score.recall.hits, score.recall.n], [7, 8]);
	assert.deepEqual([score.clean.hits, score.clean.n], [1, 4]);
	assert.equal(score.falsePerCase, Math.round((2 / 12) * 10_000) / 10_000);
	assert.deepEqual(score.ungraded, []);
	assert.deepEqual(score.cases.find((entry: { id: string }) => entry.id === 'timeout-message').missed, [0]);
	// The eval folder holds a diff and a grade per case: grade.ts can grade it again.
	const ev = JSON.parse(readFileSync(join(result.evalDir, 'eval.json'), 'utf8'));
	assert.equal(ev.schema, 'eval-runner/v1');
	assert.equal(ev.runs.length, 12);
	assert.ok(ev.runs.every((run: { config: string; grades: Record<string, { status: string }> }) => run.config === 'calibration' && run.grades.fake.status === 'ok'));
	assert.ok(existsSync(join(result.evalDir, 'runs', 'clean-rename', 'diff.patch')));
	assert.equal(ev.spent, 0.12);
	assert.match(result.text, /fake: recall 7\/8 88 % \[\d+ %, \d+ %\], false findings 0\.17 per case, clean cases flagged 1\/4 25 %/);

	// A second pass takes the grades from the cache: no cost.
	const { value: again } = await quiet(() => calibrate(loadCalibration(file), { out, now: new Date('2026-12-09T11:00:00Z') }));
	assert.equal(JSON.parse(readFileSync(join(again.evalDir, 'eval.json'), 'utf8')).spent, 0);
	assert.equal(JSON.parse(readFileSync(join(again.evalDir, 'calibration.json'), 'utf8')).graders[0].recall.hits, 7);
});

test('main: exit 2 on a bad file or option, with the usage', async () => {
	const { dir } = example();
	writeFileSync(join(dir, 'bad.json'), JSON.stringify({ name: 'x' }));
	const bad = await quiet(() => main([join(dir, 'bad.json')]));
	assert.equal(bad.value, 2);
	assert.match(bad.lines.join('\n'), /calibration\.task: required object/);
	assert.equal((await quiet(() => main(['--nope']))).value, 2);
	assert.equal((await quiet(() => main([]))).value, 2);
});

test('rescore: the grades of a pass, scored again with the current key; a changed patch is stale; no grader runs', async () => {
	const { dir, file, out } = example();
	const { value: first } = await quiet(() => calibrate(loadCalibration(file), { out, now: new Date('2026-12-09T10:00:00Z') }));
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	// A grader that cannot run: a rescore that called it would fail.
	raw.graders = [{ name: 'fake', kind: 'command', command: 'exit 9', timeoutSec: 60 }];
	// timeout-message: the fake grader names no place for it, so a new key cannot find it. page-size-default: the key moves
	// away from the finding, then `also` brings it back. menu-order: its patch changes, so its grades are stale.
	const page = raw.cases.find((entry: { id: string }) => entry.id === 'page-size-default');
	page.bugs = page.bugs.map((bug: { file: string; line: number }) => ({ ...bug, line: bug.line + 20, also: [{ file: bug.file, line: bug.line }] }));
	writeFileSync(file, JSON.stringify(raw));
	const changed = raw.cases.find((entry: { id: string; bugs: unknown[] }) => entry.bugs.length && entry.id !== 'page-size-default' && entry.id !== 'timeout-message');
	appendFileSync(join(dir, changed.patch), '\n');
	const result = await rescore(loadCalibration(file), first.evalDir, { now: new Date('2026-12-09T12:00:00Z') });
	assert.deepEqual(result.stale, [changed.id]);
	assert.equal(result.file, join(first.evalDir, 'calibration-rescore.json'));
	const saved = JSON.parse(readFileSync(result.file, 'utf8'));
	assert.equal(saved.schema, 'eval-runner/calibration/v1');
	assert.deepEqual(saved.stale, [changed.id]);
	assert.equal(saved.spentUsd, 0);
	const [score] = saved.graders;
	assert.deepEqual([score.recall.hits, score.recall.n], [6, 7]);
	assert.ok(!score.cases.some((entry: { id: string }) => entry.id === changed.id));
	assert.match(result.text, new RegExp(`Stale, not scored: ${changed.id}\\.`));
	// The first pass stays as it was.
	assert.equal(JSON.parse(readFileSync(join(first.evalDir, 'calibration.json'), 'utf8')).graders[0].recall.hits, 7);

	// A new commit at the base makes every grade stale: an error, exit 2.
	execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'later'], { cwd: join(dir, 'toy-repo'), env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' } });
	const moved = await quiet(() => main([file, '--rescore', first.evalDir]));
	assert.equal(moved.value, 2);
	assert.match(moved.lines.join('\n'), /the base changed since the pass/);
	assert.equal((await quiet(() => main([file, '--rescore', first.evalDir, '--force']))).value, 2);
	assert.equal((await quiet(() => main([file, '--rescore', join(dir, 'nothing')]))).value, 2);
});

test('main --case: grades and scores the named cases only; an unknown id is an error with the usage', async () => {
	const { file, out } = example();
	const raw = JSON.parse(readFileSync(file, 'utf8'));
	const [buggy, clean] = [raw.cases.find((entry: { bugs: unknown[] }) => entry.bugs.length), raw.cases.find((entry: { bugs: unknown[] }) => !entry.bugs.length)];
	const run = await quiet(() => main([file, '--case', buggy.id, '--out', out, '--case', clean.id]));
	assert.equal(run.value, 0);
	const folder = run.lines.join('\n').match(/Folder: (.+)/)?.[1] ?? '';
	const ev = JSON.parse(readFileSync(join(folder, 'eval.json'), 'utf8'));
	assert.deepEqual(ev.runs.map((entry: { id: string }) => entry.id).sort(), [buggy.id, clean.id].sort());
	const [score] = JSON.parse(readFileSync(join(folder, 'calibration.json'), 'utf8')).graders;
	assert.deepEqual([score.recall.n, score.clean.n], [buggy.bugs.length, 1]);

	// A rescore of a full pass with --case scores the named case only.
	const { value: full } = await quiet(() => calibrate(loadCalibration(file), { out, now: new Date('2026-12-09T13:00:00Z') }));
	assert.equal((await quiet(() => main([file, '--rescore', full.evalDir, '--case', clean.id]))).value, 0);
	const [rescored] = JSON.parse(readFileSync(join(full.evalDir, 'calibration-rescore.json'), 'utf8')).graders;
	assert.deepEqual([rescored.recall.n, rescored.clean.n, rescored.cases.length], [0, 1, 1]);

	const unknown = await quiet(() => main([file, '--case', 'no-such-case']));
	assert.equal(unknown.value, 2);
	assert.match(unknown.lines.join('\n'), /--case no-such-case: no case has this id[\s\S]*Usage:/);
	assert.equal((await quiet(() => main([file, '--case']))).value, 2);
});
