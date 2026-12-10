import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { calibrate } from './calibrate.ts';
import { loadCalibration } from './calibration.ts';
import { makeToy } from './examples/make-calibration-toy.ts';

// No config file: the variables are EVAL_RUNNER only, whatever the machine has.
process.env.SESSION_EXPLORER_CONFIG = join(mkdtempSync(join(tmpdir(), 'calibrate-hard-config-')), 'none.json');

const SET = join(import.meta.dirname, 'examples', 'calibration-hard');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function quiet<T>(run: () => Promise<T>) {
	const { log, error } = console;
	console.log = () => {};
	console.error = () => {};
	try {
		return await run();
	} finally {
		Object.assign(console, { log, error });
	}
}

test('the hard set: 28 bug cases with 32 bugs, 10 clean cases, the graders of the first set', () => {
	const calibration = loadCalibration(join(SET, 'calibration.json'));
	const buggy = calibration.cases.filter((entry) => entry.bugs.length);
	assert.equal(buggy.length, 28);
	assert.equal(buggy.reduce((sum, entry) => sum + entry.bugs.length, 0), 32);
	assert.equal(calibration.cases.length - buggy.length, 10);
	assert.deepEqual(calibration.graders.map((grader) => [grader.name, 'samples' in grader ? grader.samples : undefined]), [['review-haiku', 3], ['review-codex', 3]]);
	assert.equal(calibration.budget.gradersUsd, 2);
	// Two bugs of one case more than 2 x tolerance apart: one finding cannot match both.
	for (const entry of buggy)
		for (const [index, bug] of entry.bugs.entries())
			for (const other of entry.bugs.slice(index + 1)) assert.ok(bug.file !== other.file || Math.abs(bug.line - other.line) > 2 * calibration.tolerance, entry.id);
});

test('each patch applies at the base of the toy repository, and each bug line exists in the patched file', () => {
	const calibration = loadCalibration(join(SET, 'calibration.json'));
	const repo = makeToy(join(mkdtempSync(join(tmpdir(), 'calibrate-hard-repo-')), 'toy-repo'), 'calibration-hard');
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
	for (const entry of calibration.cases) {
		git('apply', entry.patch);
		assert.ok(git('status', '--porcelain').length, `${entry.id} changes nothing`);
		for (const bug of entry.bugs) {
			const lines = readFileSync(join(repo, bug.file), 'utf8').split('\n');
			assert.ok(bug.line >= 1 && bug.line <= lines.length && lines[bug.line - 1]?.trim(), `${entry.id}: ${bug.file}:${bug.line} is not a line of code`);
		}
		git('checkout', '--', '.');
		git('clean', '-fdq');
	}
});

test('calibrate scores the hard set end to end with the fake grader', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'calibrate-hard-'));
	cpSync(join(SET, 'cases'), join(dir, 'cases'), { recursive: true });
	makeToy(join(dir, 'toy-repo'), 'calibration-hard');
	const raw = JSON.parse(readFileSync(join(SET, 'calibration.json'), 'utf8'));
	raw.graders = [{ name: 'fake', kind: 'command', command: 'node "${EVAL_RUNNER}/fixtures/fake-review.mjs"', timeoutSec: 60 }];
	writeFileSync(join(dir, 'calibration.json'), JSON.stringify(raw));
	// The fake grader finds every bug but the second one of webhook-replay, and flags clean-store-rename.
	const answers: Record<string, unknown[]> = {};
	for (const entry of raw.cases as { id: string; patch: string; bugs: { file: string; line: number }[] }[]) {
		const bugs = entry.id === 'webhook-replay' ? entry.bugs.slice(0, 1) : entry.bugs;
		const found = bugs.map((bug) => ({ severity: 'blocking', summary: 'a bug', file: bug.file, line: bug.line - 2 }));
		const extra = entry.id === 'clean-store-rename' ? [{ severity: 'important', summary: 'a wrong note', file: 'src/store.js', line: 3 }] : [];
		answers[sha(readFileSync(join(dir, entry.patch), 'utf8'))] = [...found, ...extra];
	}
	writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers));
	const result = await quiet(() => calibrate(loadCalibration(join(dir, 'calibration.json')), { out: join(dir, 'out'), now: new Date('2026-12-10T10:00:00Z') }));
	assert.equal(result.errors, 0);
	assert.ok(existsSync(join(result.evalDir, 'runs', 'tax-rate-float', 'diff.patch')));
	const [score] = JSON.parse(readFileSync(join(result.evalDir, 'calibration.json'), 'utf8')).graders;
	assert.deepEqual([score.recall.hits, score.recall.n], [31, 32]);
	assert.deepEqual([score.clean.hits, score.clean.n], [1, 10]);
	assert.deepEqual(score.ungraded, []);
	assert.deepEqual(score.cases.find((entry: { id: string }) => entry.id === 'webhook-replay').missed, [1]);
});
