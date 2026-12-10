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

test('each patch applies at the base of the toy repository, and each bug place exists in the patched file', () => {
	const calibration = loadCalibration(join(SET, 'calibration.json'));
	const repo = makeToy(join(mkdtempSync(join(tmpdir(), 'calibrate-hard-repo-')), 'toy-repo'), 'calibration-hard');
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
	for (const entry of calibration.cases) {
		git('apply', entry.patch);
		assert.ok(git('status', '--porcelain').length, `${entry.id} changes nothing`);
		for (const place of entry.bugs.flatMap((bug) => [bug, ...(bug.also ?? [])])) {
			const lines = readFileSync(join(repo, place.file), 'utf8').split('\n');
			assert.ok(place.line >= 1 && place.line <= lines.length && lines[place.line - 1]?.trim(), `${entry.id}: ${place.file}:${place.line} is not a line of code`);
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

// A grader remark on a clean case was a real defect, six times in the first run and four times in the second. Each check
// below holds the behavior of the base that the clean patch must keep: a new failure here means a clean case is not clean.
const KEEPS_BASE = `
const m = (path) => import(\`\${process.cwd()}/src/\${path}\`);
const out = {};
const { request, HttpError } = await m('http.js');
let calls = 0;
await request(async () => { calls++; throw new HttpError(402, 'declined'); }, 'u', { sleep: async () => {} }).catch(() => {});
out.http = calls;
out.allocate = (await m('money.js')).allocate(2, [4, 1, 1]);
out.header = Object.keys((await m('webhooks.js')).parseHeader('t=1,v1=' + 'a'.repeat(64))).includes('signature');
const day = (year, month, date) => { const value = new Date(0); value.setUTCFullYear(year, month, date); return value; };
out.days = (await m('dates.js')).daysBetween(day(99, 11, 31), day(100, 0, 1));
out.truncate = await (async () => { try { (await m('text.js')).truncate(undefined, 20); return 'no error'; } catch (error) { return error.constructor.name; } })();
const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const { parseHeader } = await m('webhooks.js');
out.lastV1 = parseHeader('t=1,v1=' + a + ',v1=' + b)?.signature === b;
out.bareT = parseHeader('t,v1=' + a) === undefined;
out.lastBad = parseHeader('t=1,v1=' + a + ',v1=zz') === undefined;
const text = await m('text.js');
out.numberLabel = [text.truncate(1234, 20), text.padLabel(1234, 6)];
out.exactTie = (await m('money.js')).allocate(1000000000, [1000000002, 1000000000]);
out.timeOfDay = (await m('dates.js')).daysBetween(new Date('2026-01-31T15:00Z'), new Date('2026-03-02'));
out.store = await (async () => { try { (await m('store.js')).createStore('x').put({ id: 0n }); return 'no error'; } catch (error) { return error.message.startsWith('a record needs an id'); } })();
console.log(JSON.stringify(out));
`;

test('each clean patch keeps the toy tests green and the base behavior that a grader checked', () => {
	const calibration = loadCalibration(join(SET, 'calibration.json'));
	const repo = makeToy(join(mkdtempSync(join(tmpdir(), 'calibrate-hard-clean-')), 'toy-repo'), 'calibration-hard');
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
	const expected = {
		http: 1,
		allocate: [2, 0, 0],
		header: true,
		days: 1,
		truncate: 'TypeError',
		lastV1: true,
		bareT: true,
		lastBad: true,
		numberLabel: [1234, '1234      '],
		exactTie: [500000001, 499999999],
		timeOfDay: 29,
		store: true,
	};
	// The largest remainder rule changes this split on purpose: the exact remainders give the cent to the second part.
	const changed: Record<string, Partial<typeof expected>> = { 'clean-allocate-largest-remainder': { exactTie: [500000000, 500000000] } };
	for (const entry of calibration.cases.filter((item) => !item.bugs.length)) {
		git('apply', entry.patch);
		execFileSync(process.execPath, ['--test', 'tests/'], { cwd: repo, stdio: 'pipe' });
		const seen = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', KEEPS_BASE], { cwd: repo, encoding: 'utf8' }));
		assert.deepEqual(seen, { ...expected, ...changed[entry.id] }, entry.id);
		git('checkout', '--', '.');
		git('clean', '-fdq');
	}
});
