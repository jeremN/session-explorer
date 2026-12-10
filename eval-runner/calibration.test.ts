import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { loadCalibration, matches, parseCalibration, renderCalibration, scoreGrader, wilson } from './calibration.ts';
import type { CalibrationCase } from './calibration.ts';
import type { Grade } from './stats.ts';

// No config file: the variables are EVAL_RUNNER only, whatever the machine has.
process.env.SESSION_EXPLORER_CONFIG = join(mkdtempSync(join(tmpdir(), 'calibration-config-')), 'none.json');

const near = (actual: number, expected: number, tolerance = 1e-3) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

const valid = () => ({
	name: 'toy-review',
	task: { repo: 'toy', base: 'main' },
	graders: [{ name: 'review', kind: 'command', command: 'node grader.mjs', samples: 3 }],
	budget: { gradersUsd: 1 },
	cases: [
		{ id: 'off-by-one', patch: 'cases/off-by-one.patch', bugs: [{ file: 'src/page.js', line: 14, note: 'limit + 1' }] },
		{ id: 'clean-rename', patch: 'cases/clean-rename.patch', bugs: [] }
	]
});
const error = (change: (raw: ReturnType<typeof valid>) => unknown) => {
	const raw = valid();
	const changed = change(raw) ?? raw;
	try {
		parseCalibration(changed, '/specs');
	} catch (thrown) {
		return (thrown as Error).message;
	}
	return 'no error';
};

test('parse: the paths resolve against the folder of the file, and the defaults fill in', () => {
	const calibration = parseCalibration(valid(), '/specs');
	assert.equal(calibration.dir, '/specs');
	assert.deepEqual(calibration.task, { repo: '/specs/toy', base: 'main' });
	assert.equal(calibration.tolerance, 3);
	assert.deepEqual(calibration.cases[0], { id: 'off-by-one', patch: '/specs/cases/off-by-one.patch', bugs: [{ file: 'src/page.js', line: 14, note: 'limit + 1' }] });
	assert.deepEqual(calibration.cases[1].bugs, []);
	// The grader goes through the schema of a spec: same defaults.
	assert.deepEqual(calibration.graders[0], { name: 'review', kind: 'command', command: 'node grader.mjs', timeoutSec: 1800, blind: true, samples: 3 });
	assert.equal(parseCalibration({ ...valid(), task: { repo: 'toy' } }, '/specs').task.base, 'HEAD');
});

test('parse: each error names the field', () => {
	assert.equal(error((raw) => ({ ...raw, budget: {} })), 'calibration.budget.gradersUsd: required number above 0.000001');
	assert.equal(error((raw) => ({ ...raw, graders: [] })), 'calibration.graders: required non-empty array');
	assert.equal(error((raw) => ({ ...raw, cases: [] })), 'calibration.cases: required non-empty array');
	assert.equal(error((raw) => ({ ...raw, tolerance: -1 })), 'calibration.tolerance: required integer from 0 to 50');
	assert.equal(error((raw) => ({ ...raw, extra: 1 })), 'calibration.extra: unknown field');
	assert.equal(error((raw) => void (raw.cases[0].bugs = [{ file: 'a.js', line: 0 }] as never)), 'calibration.cases[0].bugs[0].line: required integer above 1');
	assert.equal(error((raw) => void (raw.cases[0].bugs = undefined as never)), 'calibration.cases[0].bugs: required array: [] for a clean case');
	assert.equal(error((raw) => void (raw.cases[1].id = 'off-by-one')), 'calibration.cases[1].id: duplicate id "off-by-one"');
	assert.equal(error((raw) => void (raw.cases[0].id = 'Off By One')), 'calibration.cases[0].id: must match [a-z0-9-]+');
	assert.equal(error((raw) => void ((raw.graders[0] as Record<string, unknown>).container = true)), 'calibration.graders[0].container: needs calibration.task.container');
	assert.equal(error((raw) => ({ ...raw, task: { base: 'main' } })), 'calibration.task.repo: required string');
});

test('load: a missing patch file is an error that names the case', () => {
	const dir = mkdtempSync(join(tmpdir(), 'calibration-load-'));
	mkdirSync(join(dir, 'cases'));
	writeFileSync(join(dir, 'cases', 'off-by-one.patch'), 'diff');
	writeFileSync(join(dir, 'calibration.json'), JSON.stringify(valid()));
	assert.throws(() => loadCalibration(join(dir, 'calibration.json')), /^Error: calibration\.cases\[1\]\.patch: cannot read .*clean-rename\.patch$/);
	writeFileSync(join(dir, 'cases', 'clean-rename.patch'), 'diff');
	assert.equal(loadCalibration(join(dir, 'calibration.json')).cases.length, 2);
	writeFileSync(join(dir, 'runner.json'), JSON.stringify({ ...valid(), graders: [{ name: 'review', kind: 'command', command: 'node ${EVAL_RUNNER}/graders/review.mjs' }] }));
	assert.equal((loadCalibration(join(dir, 'runner.json')).graders[0] as { command: string }).command, `node ${import.meta.dirname}/graders/review.mjs`);
	writeFileSync(join(dir, 'bad.json'), '{');
	assert.throws(() => loadCalibration(join(dir, 'bad.json')), /bad\.json: not valid JSON/);
});

test('match: same file, a line within the tolerance; no line matches no bug', () => {
	const bug = { file: 'src/page.js', line: 14 };
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/page.js', line: 17 }, bug, 3), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: './src/page.js', line: 11 }, bug, 3), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'b/src/page.js', line: 14 }, bug, 0), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/page.js', line: 18 }, bug, 3), false);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/other.js', line: 14 }, bug, 3), false);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/page.js' }, bug, 3), false);
});

test('match: a bug with other valid places matches a finding near any of them', () => {
	const bug = { file: 'src/dates.js', line: 49, also: [{ file: 'src/subscriptions.js', line: 17 }, { file: 'src/subscriptions.js', line: 23 }] };
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/dates.js', line: 50 }, bug, 3), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/subscriptions.js', line: 16 }, bug, 3), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/subscriptions.js', line: 26 }, bug, 3), true);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/subscriptions.js', line: 9 }, bug, 3), false);
	assert.equal(matches({ severity: 'blocking', summary: 's', file: 'src/dates.js', line: 17 }, bug, 3), false);
});

test('parse: `also` holds other valid places of a bug, each with a file and a line', () => {
	const raw = valid();
	raw.cases[0].bugs = [{ file: 'src/page.js', line: 14, also: [{ file: 'src/list.js', line: 3 }] } as never];
	assert.deepEqual(parseCalibration(raw, '/specs').cases[0].bugs, [{ file: 'src/page.js', line: 14, also: [{ file: 'src/list.js', line: 3 }] }]);
	assert.match(
		error((changed) => {
			changed.cases[0].bugs = [{ file: 'src/page.js', line: 14, also: [{ file: 'src/list.js' }] } as never];
		}),
		/calibration\.cases\[0\]\.bugs\[0\]\.also\[0\]\.line/
	);
});

test('wilson: the 95 % interval of a share, and [0, 1] for no sample', () => {
	const [low, high] = wilson(6, 8);
	near(low, 0.409, 2e-3);
	near(high, 0.929, 2e-3);
	assert.deepEqual(wilson(0, 0), [0, 1]);
	assert.equal(wilson(0, 5)[0], 0);
	assert.equal(wilson(5, 5)[1], 1);
});

const cases: CalibrationCase[] = [
	{ id: 'two-bugs', patch: '', bugs: [{ file: 'a.js', line: 10 }, { file: 'b.js', line: 20 }] },
	{ id: 'one-bug', patch: '', bugs: [{ file: 'c.js', line: 5 }] },
	{ id: 'clean-a', patch: '', bugs: [] },
	{ id: 'clean-b', patch: '', bugs: [] },
	{ id: 'broken', patch: '', bugs: [{ file: 'd.js', line: 1 }] }
];
const finding = (file: string, line: number, severity = 'blocking', sample?: number) => ({ severity, summary: 'x', file, line, ...(sample === undefined ? {} : { sample }) });
const ok = (findings: Grade['findings'], extra: Partial<Grade> = {}): Grade => ({ status: 'ok', findings, flagged: findings.length > 0, ...extra });

test('score: recall over the bugs, false findings per case, clean cases flagged; an ungraded case counts in none', () => {
	const grades: Record<string, Grade> = {
		'two-bugs': ok([finding('a.js', 11), finding('a.js', 40, 'important')]),
		'one-bug': ok([finding('c.js', 5, 'important')]),
		'clean-a': ok([finding('e.js', 3, 'important')]),
		'clean-b': ok([]),
		broken: { status: 'error', findings: [], note: 'exit code 3' }
	};
	const score = scoreGrader(cases, 'review', grades, 3);
	assert.deepEqual([score.recall.hits, score.recall.n], [2, 3]);
	assert.deepEqual([score.clean.hits, score.clean.n], [1, 2]);
	// two-bugs has 1 false finding, clean-a 1, the others 0: 2 over 4 graded cases.
	assert.equal(score.falsePerCase, 0.5);
	assert.deepEqual(score.foundAs, { blocking: 1, important: 1 });
	assert.deepEqual(score.ungraded, ['broken']);
	assert.deepEqual(score.cases.find((entry) => entry.id === 'two-bugs'), { id: 'two-bugs', status: 'ok', found: [0], missed: [1], falseFindings: 1, flagged: true });
	assert.deepEqual(score.cases.find((entry) => entry.id === 'broken'), { id: 'broken', status: 'error', found: [], missed: [], falseFindings: 0, note: 'exit code 3' });
	assert.ok(score.recall.low < 2 / 3 && 2 / 3 < score.recall.high);
});

test('score: with samples, a bug is found when more than half of the ok samples find it', () => {
	const samples = (statuses: Array<'ok' | 'error'>) => statuses.map((status) => ({ status, findings: 0 }));
	const grades: Record<string, Grade> = {
		// Samples 0 and 2 find a.js, only sample 1 finds b.js: a.js is found, b.js is not, and the b.js finding is no false one.
		'two-bugs': ok([finding('a.js', 10, 'blocking', 0), finding('b.js', 20, 'blocking', 1), finding('a.js', 9, 'important', 2), finding('z.js', 1, 'minor', 2)], { samples: samples(['ok', 'ok', 'ok']) }),
		// Sample 1 failed: 1 of 2 ok samples is no majority.
		'one-bug': ok([finding('c.js', 5, 'blocking', 0)], { samples: samples(['ok', 'error', 'ok']) }),
		'clean-a': ok([], { samples: samples(['ok', 'ok', 'ok']), flagged: false }),
		'clean-b': ok([finding('q.js', 2, 'minor', 1)], { samples: samples(['ok', 'ok', 'ok']), flagged: false })
	};
	const score = scoreGrader(cases.slice(0, 4), 'review', grades, 3);
	assert.deepEqual(score.cases.find((entry) => entry.id === 'two-bugs')?.found, [0]);
	assert.deepEqual(score.cases.find((entry) => entry.id === 'one-bug')?.found, []);
	// The false findings of a case are a mean over its ok samples: 1 over 3, then 1 over 3.
	near(score.cases.find((entry) => entry.id === 'two-bugs')?.falseFindings ?? 0, 1 / 3);
	near(score.falsePerCase, (1 / 3 + 0 + 0 + 1 / 3) / 4);
	// A clean case follows the merged verdict of the grader.
	assert.deepEqual([score.clean.hits, score.clean.n], [0, 2]);
});

test('score: an unknown grade misses the bugs of its case, and a clean case with one counts in no clean rate', () => {
	const unsure = (reason: string): Grade => ({ status: 'ok', findings: [], unknown: reason });
	const grades: Record<string, Grade> = {
		'two-bugs': unsure('the diff is too large to read'),
		'one-bug': ok([finding('c.js', 5)]),
		'clean-a': unsure('no context'),
		'clean-b': ok([finding('q.js', 2)])
	};
	const score = scoreGrader(cases.slice(0, 4), 'review', grades, 3);
	// A grader that cannot judge finds nothing: the two bugs count as missed.
	assert.deepEqual([score.recall.hits, score.recall.n], [1, 3]);
	// A clean case that the grader cannot judge is no false alarm and no pass: it is out of the clean rate.
	assert.deepEqual([score.clean.hits, score.clean.n], [1, 1]);
	assert.deepEqual(score.unknown, ['two-bugs', 'clean-a']);
	assert.deepEqual(score.cases.find((entry) => entry.id === 'two-bugs'), { id: 'two-bugs', status: 'ok', found: [], missed: [0, 1], falseFindings: 0, unknown: 'the diff is too large to read' });
	const text = renderCalibration({ name: 'toy-review', tolerance: 3, cases: cases.slice(0, 4), scores: [score] });
	assert.match(text, /\. Unknown: two-bugs, clean-a\./);
	assert.match(text, /\n {2}two-bugs +unknown: the diff is too large to read, found 0\/2/);
	assert.match(text, /\n {2}clean-a +clean, unknown: no context/);
	// Without an unknown grade, the field is absent.
	assert.equal('unknown' in scoreGrader(cases.slice(1, 2), 'review', grades, 3), false);
});

test('render: one block per grader with the counts, the intervals and a line per case', () => {
	const grades: Record<string, Grade> = { 'two-bugs': ok([finding('a.js', 10)]), 'one-bug': ok([]), 'clean-a': ok([]), 'clean-b': ok([finding('x.js', 1, 'important')]), broken: { status: 'timeout', findings: [] } };
	const text = renderCalibration({ name: 'toy-review', tolerance: 3, cases, scores: [scoreGrader(cases, 'review', grades, 3)] });
	assert.match(text, /^Calibration toy-review: 5 cases \(3 with 4 bugs, 2 clean\), tolerance 3 lines\./);
	assert.match(text, /\nreview: recall 1\/3 33 % \[\d+ %, \d+ %\], false findings 0\.25 per case, clean cases flagged 1\/2 50 % \[\d+ %, \d+ %\]\. Found as: blocking 1\. Not graded: broken\./);
	assert.match(text, /\n {2}two-bugs +found 1\/2, false findings 0/);
	assert.match(text, /\n {2}clean-b +clean, flagged, false findings 1/);
	assert.match(text, /\n {2}broken +timeout/);
	assert.match(text, /fewer than 30 bugs/);
});

test('task.container: the folder of the calibration file cannot hold the home or the temporary folder', () => {
	const withContainer = { ...valid(), task: { ...valid().task, container: { image: 'app' } } };
	for (const dir of [homedir(), dirname(homedir()), tmpdir()]) assert.throws(() => parseCalibration(withContainer, dir), /calibration\.task\.container: the folder of the file holds the (home|temporary) folder/);
	assert.doesNotThrow(() => parseCalibration(valid(), homedir()));
	assert.doesNotThrow(() => parseCalibration(withContainer, join(homedir(), 'no-such-suite')));
});
