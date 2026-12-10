import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { realExec } from './exec.ts';
import type { Exec } from './exec.ts';
import { gradeKey, graderOutput, main, patternFindings } from './grade.ts';
import type { PatternGrader } from './spec.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-grade-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

// Two files changed, one deleted. Line numbers are those of the new file.
const PATCH = [
	'diff --git a/src/a.ts b/src/a.ts',
	'index 1111111..2222222 100644',
	'--- a/src/a.ts',
	'+++ b/src/a.ts',
	'@@ -1,3 +1,4 @@',
	' const one = 1;',
	'-const two = x as Two;',
	'+const two = x as Two;  ',
	'+++i;',
	' const three = 3;',
	'@@ -10,2 +11,3 @@ function f() {',
	' a();',
	'+b(y as Bee);',
	' c();',
	'diff --git a/notes.md b/notes.md',
	'new file mode 100644',
	'--- /dev/null',
	'+++ b/notes.md',
	'@@ -0,0 +1,2 @@',
	'+use it as Text',
	'+done',
	'\\ No newline at end of file',
	'diff --git a/old/gone.md b/old/gone.md',
	'deleted file mode 100644',
	'--- a/old/gone.md',
	'+++ /dev/null',
	'@@ -1 +0,0 @@',
	'-removed as Gone',
	''
].join('\n');

const rules = (extra: Partial<PatternGrader> = {}): PatternGrader => ({
	name: 'rules',
	kind: 'pattern',
	rules: [{ name: 'no-as-cast', pattern: '\\bas [A-Z]\\w+', paths: '\\.ts$', severity: 'minor' }, { name: 'plus', pattern: '^\\+\\+i', severity: 'nit' }],
	require: [],
	...extra
});

test('a pattern rule finds the added lines of the matching files, with the line number of the new file', () => {
	assert.deepEqual(patternFindings(rules(), PATCH), [
		{ severity: 'minor', rule: 'no-as-cast', file: 'src/a.ts', line: 2, summary: 'const two = x as Two;' },
		// An added line can start with ++: it is still a line of the hunk, not a file header.
		{ severity: 'nit', rule: 'plus', file: 'src/a.ts', line: 3, summary: '++i;' },
		{ severity: 'minor', rule: 'no-as-cast', file: 'src/a.ts', line: 12, summary: 'b(y as Bee);' }
	]);
	// Without paths a rule reads every file. A deleted line never matches.
	const all = patternFindings(rules({ rules: [{ name: 'cast', pattern: 'as [A-Z]', severity: 'minor' }] }), PATCH);
	assert.deepEqual(all.map((finding) => `${finding.file}:${finding.line}`), ['src/a.ts:2', 'src/a.ts:12', 'notes.md:1']);
	// The summary is the trimmed line, 200 characters at most.
	const long = patternFindings(rules({ rules: [{ name: 'x', pattern: 'x', severity: 'minor' }] }), `--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+${'x'.repeat(300)}\n`);
	assert.equal(long[0].summary.length, 200);
});

test('a require rule gives one finding when no changed file matches, and a deleted file does not count', () => {
	const grader = rules({
		rules: [],
		require: [
			{ name: 'notes', paths: '\\.md$', severity: 'important' },
			{ name: 'changeset', paths: '^\\.changeset/', severity: 'important' },
			{ name: 'gone', paths: '^old/', severity: 'minor' }
		]
	});
	assert.deepEqual(patternFindings(grader, PATCH), [
		{ severity: 'important', rule: 'changeset', summary: 'no changed file matches ^\\.changeset/' },
		{ severity: 'minor', rule: 'gone', summary: 'no changed file matches ^old/' }
	]);
});

test('a grader can answer unknown with a reason: it is no finding, and a finding wins over it', () => {
	assert.deepEqual(graderOutput('{"findings":[],"verdict":"unknown","reason":"the diff is too large to read","costUsd":0.1}'), { findings: [], unknown: 'the diff is too large to read', costUsd: 0.1 });
	// A finding is a decision: the run is flagged, and the unknown is dropped.
	assert.deepEqual(graderOutput('{"findings":[{"severity":"minor","summary":"s"}],"verdict":"unknown","reason":"r"}'), { findings: [{ severity: 'minor', summary: 's' }] });
	assert.equal(graderOutput('{"findings":[],"verdict":"unknown"}'), 'a verdict unknown needs a reason: a string that tells why the grader cannot judge');
	assert.equal(graderOutput('{"findings":[],"verdict":"unknown","reason":"  "}'), 'a verdict unknown needs a reason: a string that tells why the grader cannot judge');
	assert.equal(graderOutput('{"findings":[],"verdict":"pass"}'), 'verdict must be "unknown" or absent: the findings give the other verdicts');
	// Without a verdict, the output keeps its shape.
	assert.deepEqual(graderOutput('{"findings":[]}'), { findings: [] });
});

async function git(cwd: string, ...args: string[]) {
	const result = await realExec('git', ['-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args], { cwd });
	assert.equal(result.code, 0, result.stderr);
	return result.stdout.trim();
}

// The grader script writes what it saw next to it, then prints its findings. Its first argument picks a behavior.
// `first` finds something in sample 0 only. `fail-second` fails in sample 1 only.
const GRADER = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const mode = process.argv[2];
const sample = process.env.EVAL_SAMPLE;
if (mode === 'bad') { console.log('not json'); process.exit(0); }
if (mode === 'fail' || (mode === 'fail-second' && sample === '1')) { console.error('boom'); process.exit(3); }
if (mode === 'stack') { console.error("node:internal/modules/cjs/loader:1228\\n  throw err;\\n  ^\\n\\nError: Cannot find module '/x/graders/review-lite.mjs'\\n" + Array.from({ length: 8 }, (_, i) => '    at Module.frame' + i + ' (node:internal/modules/run_main:171:5)').join('\\n')); process.exit(1); }
if (mode === 'slow') await new Promise((wake) => setTimeout(wake, 5000));
// Another grade process saves its own grade while this one runs.
if (mode === 'rival') { const file = process.env.FAKE_EVAL_JSON; const ev = JSON.parse(readFileSync(file, 'utf8')); for (const run of ev.runs) run.grades = { ...run.grades, other: { status: 'ok', findings: [], flagged: false } }; writeFileSync(file, JSON.stringify(ev)); }
const id = process.env.EVAL_GRADE_ID;
writeFileSync(join(process.env.EVAL_SPEC_DIR, 'seen-' + id + '-' + sample + '.json'), JSON.stringify({ id, sample, base: process.env.EVAL_BASE, diff: process.env.EVAL_DIFF, diffText: readFileSync(process.env.EVAL_DIFF, 'utf8'), specDir: process.env.EVAL_SPEC_DIR, cwd: process.cwd(), answer: readFileSync('answer.txt', 'utf8'), harness: existsSync('HARNESS.md'), rules: readFileSync('rules.md', 'utf8'), env: process.env }));
// \`unknown\` cannot judge. \`unknown-first\` cannot judge in sample 0 only, \`unknown-most\` in samples 0 and 1.
const unsure = mode === 'unknown' || (mode === 'unknown-first' && sample === '0') || (mode === 'unknown-most' && sample !== '2');
if (unsure) { console.log(JSON.stringify({ findings: [], verdict: 'unknown', reason: 'the diff is too large to read', costUsd: 0.4 })); process.exit(0); }
const findings = mode === 'first' && sample !== '0' ? [] : [{ severity: 'minor', summary: 'answer is hard-coded', file: 'answer.txt', line: 1, extra: 'dropped' }];
console.log(JSON.stringify({ findings, costUsd: 0.4 }));
`;

// A repo at its base commit, a saved eval of two configs, and a grader script in the spec folder. The config names and
// the run ids are distinct words, so a test can look for them in what the grader saw.
async function fixture(name: string, graders: unknown[], budget: Record<string, number> = {}) {
	const repo = join(root, name, 'repo');
	mkdirSync(repo, { recursive: true });
	await git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'answer.txt'), '0\n');
	writeFileSync(join(repo, 'rules.md'), 'base rules\n');
	await git(repo, 'add', '-A');
	await git(repo, 'commit', '-q', '-m', 'base');
	const base = await git(repo, 'rev-parse', 'HEAD');
	const specDir = join(root, name, 'spec');
	mkdirSync(specDir);
	writeFileSync(join(specDir, 'grader.mjs'), GRADER);
	const evalDir = join(root, name, 'out', 'e1');
	// Each run has its own diff, so no run reuses the grade of another from the grade cache.
	const patchOf = (answer: number) => `diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-0\n+${answer}\n`;
	const patches: Record<string, string> = { 'zebra-config-1': patchOf(42), 'yak-config-1': patchOf(43), 'zebra-config-2': '' };
	const runs = [
		{ id: 'zebra-config-1', config: 'zebra-config', status: 'ok', diff: { files: 1, added: 1, deleted: 1 } },
		{ id: 'yak-config-1', config: 'yak-config', status: 'timeout', diff: { files: 1, added: 1, deleted: 1 } },
		{ id: 'yak-config-2', config: 'yak-config', status: 'error', note: 'crash' },
		{ id: 'zebra-config-2', config: 'zebra-config', status: 'ok', diff: { files: 0, added: 0, deleted: 0 } }
	];
	for (const run of runs) {
		mkdirSync(join(evalDir, 'runs', run.id), { recursive: true });
		if (run.id in patches) writeFileSync(join(evalDir, 'runs', run.id, 'diff.patch'), patches[run.id]);
	}
	const task = { repo, base: 'HEAD', prompt: 'Make it 42.', timeoutSec: 60, acceptance: { command: 'true', timeoutSec: 30 } };
	// zebra-config writes a harness file and edits a file of the base: a blind grader must see neither.
	const configs = [{ name: 'zebra-config', files: { 'HARNESS.md': { text: 'zebra rules\n' } }, edits: [{ file: 'rules.md', append: 'zebra edit\n' }] }, { name: 'yak-config' }];
	const ev = {
		schema: 'eval-runner/v1',
		id: 'e1',
		name,
		baseSha: base,
		spec: { name, dir: specDir, task, budget: { perRunUsd: 1, perEvalUsd: 6, ...budget }, runs: 2, configs, graders },
		configs: configs.map((config) => ({ name: config.name, agent: 'claude', model: null, pass: { passed: 0, n: 2 }, metrics: {} })),
		runs
	};
	writeFileSync(join(evalDir, 'eval.json'), JSON.stringify(ev));
	return { repo, base, specDir, evalDir, task, patches };
}

const review = (mode: string, extra: Record<string, unknown> = {}) => ({ name: 'review', kind: 'command', command: `node "$EVAL_SPEC_DIR/grader.mjs" ${mode}`, timeoutSec: 60, blind: true, ...extra });
const saved = (evalDir: string) => JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8'));
const seen = (specDir: string) => readdirSync(specDir).filter((file) => file.startsWith('seen-')).map((file) => JSON.parse(readFileSync(join(specDir, file), 'utf8')));

async function quiet(run: () => Promise<number>) {
	const lines: string[] = [];
	const { log, error } = console;
	console.log = (line: string) => lines.push(String(line));
	console.error = (line: string) => lines.push(String(line));
	try {
		return { code: await run(), lines };
	} finally {
		Object.assign(console, { log, error });
	}
}

test('a command grader runs blind in a new clone of the change, and its findings go to the record and the config stats', async () => {
	const { base, specDir, evalDir, patches } = await fixture('command', [review('ok')]);
	const { code, lines } = await quiet(() => main([evalDir]));
	assert.equal(code, 0, lines.join('\n'));
	const ev = saved(evalDir);
	const grades = Object.fromEntries(ev.runs.map((run: { id: string; grades?: Record<string, unknown> }) => [run.id, run.grades?.review]));
	for (const id of ['zebra-config-1', 'yak-config-1']) {
		assert.equal(grades[id].status, 'ok');
		assert.match(grades[id].id, /^[0-9a-f]{8}$/);
		assert.deepEqual(grades[id].findings, [{ severity: 'minor', summary: 'answer is hard-coded', file: 'answer.txt', line: 1 }]);
		assert.equal(grades[id].costUsd, 0.4);
		assert.equal(typeof grades[id].durationMs, 'number');
		assert.match(readFileSync(join(evalDir, 'runs', id, 'grade-review.log'), 'utf8'), /answer is hard-coded/);
	}
	// A run that did not finish, and a run with no change, are not graded.
	assert.equal(grades['yak-config-2'].status, 'skipped');
	assert.equal(grades['zebra-config-2'].status, 'skipped');
	assert.deepEqual(ev.configs.map((config: { grades: unknown }) => config.grades), [
		{ review: { graded: 1, withFindings: 1, findings: 1, bySeverity: { minor: 1 } } },
		{ review: { graded: 1, withFindings: 1, findings: 1, bySeverity: { minor: 1 } } }
	]);

	const views = seen(specDir);
	assert.equal(views.length, 2);
	for (const view of views) {
		// The grade id is the one of the record: it links the view to its run.
		const runId = ['zebra-config-1', 'yak-config-1'].find((id) => grades[id].id === view.id)!;
		assert.ok(runId, view.id);
		assert.equal(view.base, base);
		assert.equal(view.specDir, specDir);
		assert.equal(view.answer, runId === 'zebra-config-1' ? '42\n' : '43\n');
		assert.equal(view.diffText, patches[runId]);
		// The clone holds the base, not the harness files or the edits of the config.
		assert.equal(view.harness, false);
		assert.equal(view.rules, 'base rules\n');
		// The copy of the patch is named by the grade id.
		assert.ok(view.diff.endsWith(`${view.id}.patch`));
		// Blind: no config name and no run id in the cwd, the patch path or the environment. Both are gone after the grade.
		for (const word of ['zebra-config', 'yak-config']) {
			assert.ok(!view.cwd.includes(word) && !view.diff.includes(word), view.cwd);
			for (const [key, value] of Object.entries(view.env as Record<string, string>)) assert.ok(!String(value).includes(word), `${key}=${value}`);
		}
		assert.equal(existsSync(view.cwd), false);
		assert.equal(existsSync(view.diff), false);
	}
	// The progress lines name the grade id and the grader, never the config. The summary at the end names the configs.
	const progress = lines.filter((line) => line.startsWith('['));
	assert.equal(progress.length, 2);
	for (const line of progress) {
		assert.match(line, /^\[\d\/2\] [0-9a-f]{8} review ok, 1 finding, 0\.4 \$$/);
		assert.doesNotMatch(line, /zebra|yak/);
	}
	assert.ok(lines.some((line) => /zebra-config/.test(line) && /1\/1/.test(line)), lines.join('\n'));
});

test('a grade is reused from the cache at no cost, and --force runs the grader again', async () => {
	// The first grade costs 0.4 $: it reaches the budget, so the second grade of the pass gets the status budget.
	const { specDir, evalDir } = await fixture('cache', [review('ok')], { gradersUsd: 0.3 });
	assert.equal((await quiet(() => main([evalDir]))).code, 0);
	assert.equal(seen(specDir).length, 1, 'the budget stops the second grade');
	const first = saved(evalDir).runs.map((run: { grades: { review: { status: string } } }) => run.grades.review.status);
	assert.deepEqual(first.filter((status: string) => status !== 'skipped').sort(), ['budget', 'ok']);

	// The second pass reuses the cached grade, so the budget still allows one new grade.
	const again = await quiet(() => main([evalDir]));
	assert.equal(again.code, 0);
	assert.equal(seen(specDir).length, 2);
	const grades = saved(evalDir).runs.flatMap((run: { grades: { review: { status: string; cached?: boolean } } }) => (run.grades.review.status === 'ok' ? [run.grades.review] : []));
	assert.equal(grades.length, 2);
	assert.equal(grades.filter((grade: { cached?: boolean }) => grade.cached).length, 1);
	assert.ok(again.lines.some((line) => / review ok, 1 finding, cached$/.test(line)), again.lines.join('\n'));
	assert.ok(existsSync(join(evalDir, '..', 'cache', 'grades')));

	const forced = await quiet(() => main([evalDir, '--force', '--runs', 'zebra-config-1']));
	assert.equal(forced.code, 0);
	assert.equal(seen(specDir).length, 3);
	assert.equal(saved(evalDir).runs[0].grades.review.cached, undefined);
});

test('a grade saved by another process while this one runs stays in eval.json', async () => {
	const { evalDir } = await fixture('rival', [review('rival', { passEnv: ['FAKE_EVAL_JSON'] })]);
	process.env.FAKE_EVAL_JSON = join(evalDir, 'eval.json');
	try {
		await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	} finally {
		delete process.env.FAKE_EVAL_JSON;
	}
	const run = saved(evalDir).runs.find((entry: { id: string }) => entry.id === 'zebra-config-1');
	assert.equal(run.grades.review.status, 'ok');
	assert.deepEqual(run.grades.other, { status: 'ok', findings: [], flagged: false });
});

test('the note of a crashed grader names its error line, not the end of its stack', async () => {
	const { evalDir } = await fixture('stack', [{ ...review('stack'), name: 'crash' }]);
	await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	const { grades } = saved(evalDir).runs[0];
	assert.equal(grades.crash.status, 'error');
	assert.match(grades.crash.note, /^exit code 1: Error: Cannot find module '\/x\/graders\/review-lite\.mjs'$/);
});

test('invalid JSON and a non-zero exit give an error grade, a slow grader a timeout grade, and grade.ts exits 1', async () => {
	const { evalDir } = await fixture('errors', [review('bad'), { ...review('fail'), name: 'crash' }, { ...review('slow'), name: 'slow', timeoutSec: 0.5 }]);
	const { code } = await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	assert.equal(code, 1);
	const { grades } = saved(evalDir).runs[0];
	assert.equal(grades.review.status, 'error');
	assert.match(grades.review.note, /JSON/);
	assert.equal(grades.crash.status, 'error');
	assert.match(grades.crash.note, /exit code 3.*boom/);
	assert.equal(grades.slow.status, 'timeout');
	assert.deepEqual(grades.slow.findings, []);
	// --runs leaves the other runs as they were.
	assert.equal(saved(evalDir).runs[1].grades, undefined);
});

test('a pattern grader needs no clone; --graders picks the graders and keeps the grades of the others', async () => {
	const pattern = { name: 'rules', kind: 'pattern', rules: [{ name: 'magic', pattern: '\\b42\\b', severity: 'minor' }], require: [{ name: 'tests', paths: '\\.test\\.', severity: 'important' }] };
	const { specDir, evalDir } = await fixture('pattern', [review('ok'), pattern]);
	assert.equal((await quiet(() => main([evalDir, '--graders', 'rules']))).code, 0);
	assert.equal(seen(specDir).length, 0);
	const [run] = saved(evalDir).runs;
	assert.deepEqual(run.grades.rules.findings, [
		{ severity: 'minor', rule: 'magic', file: 'answer.txt', line: 1, summary: '42' },
		{ severity: 'important', rule: 'tests', summary: 'no changed file matches \\.test\\.' }
	]);
	assert.equal(run.grades.review, undefined);
	assert.equal((await quiet(() => main([evalDir, '--graders', 'review']))).code, 0);
	assert.ok(saved(evalDir).runs[0].grades.rules);
	assert.equal(saved(evalDir).runs[0].grades.review.status, 'ok');
});

test('a non-blind grader gets the config and the run id; --spec must name the same task and adds its graders', async () => {
	const { specDir, evalDir, task } = await fixture('open', [review('ok', { blind: false })]);
	assert.equal((await quiet(() => main([evalDir, '--runs', 'zebra-config-1']))).code, 0);
	const [view] = seen(specDir);
	assert.equal(view.env.EVAL_CONFIG, 'zebra-config');
	assert.equal(view.env.EVAL_RUN_ID, 'zebra-config-1');
	// A non-blind grader gets the clone of the run: the files and the edits of its config.
	assert.equal(view.harness, true);
	assert.equal(view.rules, 'base rules\nzebra edit\n');

	const other = join(specDir, 'other.json');
	writeFileSync(other, JSON.stringify({ name: 'x', task: { ...task, prompt: 'Something else.' }, budget: { perRunUsd: 1, perEvalUsd: 1 }, configs: [{ name: 'a' }], graders: [{ name: 'rules', kind: 'pattern', rules: [{ name: 'magic', pattern: '42', severity: 'minor' }] }] }));
	assert.equal((await quiet(() => main([evalDir, '--spec', other]))).code, 2);
	const same = join(specDir, 'same.json');
	writeFileSync(same, JSON.stringify({ name: 'x', task, budget: { perRunUsd: 1, perEvalUsd: 1 }, configs: [{ name: 'a' }], graders: [{ name: 'rules', kind: 'pattern', rules: [{ name: 'magic', pattern: '42', severity: 'minor' }] }] }));
	assert.equal((await quiet(() => main([evalDir, '--spec', same, '--graders', 'rules']))).code, 0);
	const ev = saved(evalDir);
	assert.deepEqual(ev.spec.graders.map((grader: { name: string }) => grader.name), ['review', 'rules']);
	assert.equal(ev.runs[0].grades.rules.findings.length, 1);

	assert.equal((await quiet(() => main([evalDir, '--graders', 'ghost']))).code, 2);
	assert.equal((await quiet(() => main([evalDir, '--nope']))).code, 2);
	assert.equal((await quiet(() => main([join(root, 'nowhere')]))).code, 2);
});

type SampledGrade = { status: string; id: string; findings: { sample?: number }[]; flagged?: boolean; costUsd?: number; note?: string; cached?: boolean; samples?: { status: string; findings: number; costUsd?: number; durationMs?: number; note?: string }[] };
const HARD_CODED = { severity: 'minor', summary: 'answer is hard-coded', file: 'answer.txt', line: 1 };
const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('samples run the grader N times in one clone with one grade id; majority and union merge the samples to one verdict', async () => {
	const { specDir, evalDir } = await fixture('samples', [{ ...review('first'), name: 'majority', samples: 3 }, { ...review('first'), name: 'union', samples: 3, merge: 'union' }, review('ok')]);
	const { code, lines } = await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	assert.equal(code, 0, lines.join('\n'));
	const grades: Record<string, SampledGrade> = saved(evalDir).runs[0].grades;

	// Only sample 0 finds something: one sample of three is no majority, but it is enough for a union.
	assert.equal(grades.majority.status, 'ok');
	assert.equal(grades.majority.flagged, false);
	assert.deepEqual(grades.majority.findings, [{ ...HARD_CODED, sample: 0 }]);
	assert.equal(grades.union.flagged, true);
	assert.deepEqual(grades.union.findings, [{ ...HARD_CODED, sample: 0 }]);
	// One summary per sample, and the cost of the grade is the sum of the sample costs.
	assert.deepEqual(grades.majority.samples!.map(({ status, findings, costUsd }) => ({ status, findings, costUsd })), [
		{ status: 'ok', findings: 1, costUsd: 0.4 },
		{ status: 'ok', findings: 0, costUsd: 0.4 },
		{ status: 'ok', findings: 0, costUsd: 0.4 }
	]);
	for (const sample of grades.majority.samples!) assert.equal(typeof sample.durationMs, 'number');
	near(grades.majority.costUsd, 1.2);
	// One sample: flagged is set too, and the grade keeps the shape it had before samples existed.
	assert.equal(grades.review.flagged, true);
	assert.deepEqual(grades.review.findings, [HARD_CODED]);
	assert.equal('samples' in grades.review, false);

	// The samples of a grade share its id and its clone, and each knows its index.
	const views = seen(specDir).filter((view) => view.id === grades.majority.id);
	assert.deepEqual(views.map((view) => view.env.EVAL_SAMPLE).sort(), ['0', '1', '2']);
	assert.equal(new Set(views.map((view) => view.cwd)).size, 1);
	assert.equal(seen(specDir).find((view) => view.id === grades.review.id).env.EVAL_SAMPLE, '0');
	assert.match(readFileSync(join(evalDir, 'runs', 'zebra-config-1', 'grade-majority.log'), 'utf8'), /\[sample 0\][\s\S]*\[sample 1\][\s\S]*\[sample 2\]/);

	// The stats count the flagged runs, and the findings of the union.
	const stats = saved(evalDir).configs[0].grades;
	assert.deepEqual(stats.majority, { graded: 1, withFindings: 0, findings: 1, bySeverity: { minor: 1 } });
	assert.deepEqual(stats.union, { graded: 1, withFindings: 1, findings: 1, bySeverity: { minor: 1 } });

	assert.ok(lines.some((line) => /^\[\d\/3\] [0-9a-f]{8} majority ok, 3\/3 samples, not flagged, 1 finding, 1\.2 \$$/.test(line)), lines.join('\n'));
	assert.ok(lines.some((line) => /^\[\d\/3\] [0-9a-f]{8} union ok, 3\/3 samples, flagged, 1 finding, 1\.2 \$$/.test(line)), lines.join('\n'));
	assert.ok(lines.some((line) => /^\[\d\/3\] [0-9a-f]{8} review ok, 1 finding, 0\.4 \$$/.test(line)), lines.join('\n'));

	// A second pass reuses the whole grade from the cache.
	const again = await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	assert.equal(seen(specDir).length, 7);
	const cached: SampledGrade = saved(evalDir).runs[0].grades.majority;
	assert.equal(cached.cached, true);
	assert.equal(cached.samples!.length, 3);
	assert.ok(again.lines.some((line) => / majority ok, 3\/3 samples, not flagged, 1 finding, cached$/.test(line)), again.lines.join('\n'));
});

test('a failing sample among ok ones keeps the grade ok; without a majority of ok samples the grade is an error', async () => {
	const { evalDir } = await fixture('flaky', [{ ...review('fail-second'), name: 'flaky', samples: 3 }, { ...review('fail-second'), name: 'even', samples: 2 }]);
	const { code } = await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	assert.equal(code, 1);
	const grades: Record<string, SampledGrade> = saved(evalDir).runs[0].grades;
	assert.equal(grades.flaky.status, 'ok');
	assert.equal(grades.flaky.flagged, true);
	assert.deepEqual(grades.flaky.samples!.map((sample) => sample.status), ['ok', 'error', 'ok']);
	assert.match(grades.flaky.samples![1].note!, /exit code 3.*boom/);
	assert.deepEqual(grades.flaky.findings.map((finding) => finding.sample), [0, 2]);
	near(grades.flaky.costUsd, 0.8);
	// One ok sample of two is no majority.
	assert.equal(grades.even.status, 'error');
	assert.match(grades.even.note!, /exit code 3.*boom/);
	assert.deepEqual(grades.even.samples!.map((sample) => sample.status), ['ok', 'error']);
});

test('an unknown grade is ok with its reason and no flagged; the stats count it apart from the graded runs', async () => {
	const { evalDir } = await fixture('unknown', [review('unknown')]);
	const { code, lines } = await quiet(() => main([evalDir]));
	assert.equal(code, 0, lines.join('\n'));
	const ev = saved(evalDir);
	const grade: SampledGrade & { unknown?: string } = ev.runs[0].grades.review;
	assert.equal(grade.status, 'ok');
	assert.equal(grade.unknown, 'the diff is too large to read');
	assert.equal('flagged' in grade, false);
	assert.deepEqual(grade.findings, []);
	assert.deepEqual(ev.configs[0].grades, { review: { graded: 0, withFindings: 0, findings: 0, bySeverity: {}, unknown: 1 } });
	assert.ok(lines.some((line) => /^\[\d\/2\] [0-9a-f]{8} review ok, unknown: the diff is too large to read, 0\.4 \$$/.test(line)), lines.join('\n'));
	assert.match(lines.join('\n'), /^zebra-config review: 0\/0 runs with findings, 0 findings, 1 unknown$/m);
	// The cache keeps the unknown: a second pass does not flag the run.
	await quiet(() => main([evalDir]));
	const cached: SampledGrade & { unknown?: string } = saved(evalDir).runs[0].grades.review;
	assert.equal(cached.cached, true);
	assert.equal(cached.unknown, 'the diff is too large to read');
	assert.equal('flagged' in cached, false);
});

test('samples: an unknown sample does not vote; without a majority of deciding samples the grade is unknown', async () => {
	const { evalDir } = await fixture('unknown-samples', [
		{ ...review('unknown-first'), name: 'one', samples: 3 },
		{ ...review('unknown-most'), name: 'most', samples: 3 },
		{ ...review('unknown-most'), name: 'union', samples: 3, merge: 'union' }
	]);
	const { code, lines } = await quiet(() => main([evalDir, '--runs', 'zebra-config-1']));
	assert.equal(code, 0, lines.join('\n'));
	const grades: Record<string, Omit<SampledGrade, 'samples'> & { unknown?: string; samples?: { unknown?: true }[] }> = saved(evalDir).runs[0].grades;
	// Two samples of three decide, and both find something.
	assert.equal(grades.one.flagged, true);
	assert.equal(grades.one.unknown, undefined);
	assert.deepEqual(grades.one.samples!.map((sample) => sample.unknown ?? false), [true, false, false]);
	// One sample of three decides: no majority, so the grade cannot say.
	assert.equal(grades.most.status, 'ok');
	assert.equal('flagged' in grades.most, false);
	assert.equal(grades.most.unknown, '2 of 3 ok samples cannot judge: the diff is too large to read');
	assert.deepEqual(grades.most.findings.map((finding) => finding.sample), [2]);
	// A union flags on one finding: a finding is a decision.
	assert.equal(grades.union.flagged, true);
	assert.equal(grades.union.unknown, undefined);
});

test('the budget stops a grade between two samples, and a grade with no sample run gets the status budget', async () => {
	// A sample costs 0.4 $. After two samples (0.8 $) a third would pass the 0.9 $ budget, so it does not run, and the next grade does not run.
	const { specDir, evalDir } = await fixture('sample-budget', [{ ...review('ok'), samples: 3 }], { gradersUsd: 0.9 });
	assert.equal((await quiet(() => main([evalDir]))).code, 0);
	assert.equal(seen(specDir).length, 2);
	const grades: SampledGrade[] = saved(evalDir).runs.flatMap((run: { grades: { review: SampledGrade } }) => (run.grades.review.status === 'skipped' ? [] : [run.grades.review]));
	const partial = grades.find((grade) => grade.status === 'ok')!;
	assert.deepEqual(partial.samples!.map((sample) => sample.status), ['ok', 'ok', 'budget']);
	near(partial.costUsd, 0.8);
	assert.match(partial.note!, /2 of 3 samples/);
	const stopped = grades.find((grade) => grade.status !== 'ok')!;
	assert.equal(stopped.status, 'budget');
	// A grade with a sample cut by the budget does not go to the cache: the next pass runs all its samples.
	assert.equal(existsSync(join(evalDir, '..', 'cache', 'grades')), false);
});

test('a grade or a sample starts only when its estimate fits the budget, so the graders never overrun', async () => {
	// A sample costs 0.4 $. The first grade runs (nothing spent). The second would end at 0.8 $, above 0.7 $: it does not start.
	const grades = await fixture('fit-grades', [review('ok')], { gradersUsd: 0.7 });
	assert.equal((await quiet(() => main([grades.evalDir]))).code, 0);
	assert.equal(seen(grades.specDir).length, 1);
	const statuses = saved(grades.evalDir).runs.flatMap((run: { grades: { review: { status: string } } }) => (run.grades.review.status === 'skipped' ? [] : [run.grades.review.status]));
	assert.deepEqual(statuses.sort(), ['budget', 'ok']);

	// Samples: the first runs, the second ends at 0.8 $ on a 0.7 $ budget and does not start. The spend stays under the cap.
	const samples = await fixture('fit-samples', [{ ...review('ok'), samples: 3 }], { gradersUsd: 0.7 });
	const { lines } = await quiet(() => main([samples.evalDir, '--runs', 'zebra-config-1']));
	assert.equal(seen(samples.specDir).length, 1);
	assert.deepEqual((saved(samples.evalDir).runs[0].grades.review as SampledGrade).samples!.map((sample) => sample.status), ['ok', 'budget', 'budget']);
	assert.ok(lines.includes('Graders spent 0.4 $.'), lines.join('\n'));
});

test('samples 1 and merge majority keep the cache key of a grader without them', async () => {
	const { specDir, evalDir } = await fixture('sample-key', [review('ok')]);
	assert.equal((await quiet(() => main([evalDir, '--runs', 'zebra-config-1']))).code, 0);
	const ev = saved(evalDir);
	ev.spec.graders = [review('ok', { samples: 1, merge: 'majority' })];
	writeFileSync(join(evalDir, 'eval.json'), JSON.stringify(ev));
	// A grade from the cache of an older version has no flagged: the runner sets it from the findings.
	const cacheDir = join(evalDir, '..', 'cache', 'grades');
	for (const file of readdirSync(cacheDir)) {
		const entry = JSON.parse(readFileSync(join(cacheDir, file), 'utf8'));
		delete entry.grade.flagged;
		writeFileSync(join(cacheDir, file), JSON.stringify(entry));
	}
	assert.equal((await quiet(() => main([evalDir, '--runs', 'zebra-config-1']))).code, 0);
	assert.equal(seen(specDir).length, 1);
	assert.equal(saved(evalDir).runs[0].grades.review.cached, true);
	assert.equal(saved(evalDir).runs[0].grades.review.flagged, true);
});

test('a blind grader clones the base from the mirror in the cache, not from the source repo', async () => {
	const { repo, evalDir, base } = await fixture('mirrored', [review('ok')]);
	const calls: string[][] = [];
	const exec: Exec = (command, args, options) => {
		if (command === 'git') calls.push(args);
		return realExec(command, args, options);
	};
	const { code, lines } = await quiet(() => main([evalDir], exec));
	assert.equal(code, 0, lines.join('\n'));
	const mirrors = readdirSync(join(evalDir, '..', 'cache', 'mirrors'));
	assert.equal(mirrors.length, 1);
	const mirror = join(evalDir, '..', 'cache', 'mirrors', mirrors[0]);
	const fetches = calls.filter((args) => args[0] === 'fetch' && args.includes('--no-tags') && args.includes(base));
	assert.equal(fetches.length >= 2, true);
	for (const args of fetches) {
		assert.ok(args.includes(mirror), args.join(' '));
		assert.ok(!args.includes(repo), args.join(' '));
	}
});

test('a description does not change the grade key', () => {
	const target = { baseSha: 'abc', spec: { dir: '/specs' } } as Parameters<typeof gradeKey>[0];
	const grader = { name: 'review', kind: 'command' as const, command: 'true', timeoutSec: 60, blind: false };
	const config = { name: 'baseline', model: 'sonnet' };
	assert.equal(gradeKey(target, { ...grader, description: 'An opus review.' }, 'diff', { ...config, description: 'As installed.' }), gradeKey(target, grader, 'diff', config));
});

test('golden: a grader without the newer fields keeps its key', () => {
	const target = { baseSha: 'abc', spec: { dir: '/specs' } } as Parameters<typeof gradeKey>[0];
	assert.equal(gradeKey(target, { name: 'review', kind: 'command', command: 'true', timeoutSec: 60, blind: false }, 'diff', { name: 'baseline', model: 'sonnet' }), 'bfcedccbbd949ebd89ba6b3840bec00c3723f3f4b771f781d0baf85fa584befb');
});

test('a command grader does not see a host variable, unless passEnv names it', async () => {
	const command = `printf '{"findings":[{"severity":"minor","summary":"[%s]"}]}' "$EVAL_CANARY_HOST"`;
	const grader = (name: string, extra = {}) => ({ name, kind: 'command', command, timeoutSec: 60, blind: true, ...extra });
	const { evalDir } = await fixture('clean-env', [grader('closed'), grader('open', { passEnv: ['EVAL_CANARY_HOST', 'EVAL_NOT_SET'] })]);
	process.env.EVAL_CANARY_HOST = 'secret';
	try {
		const { code, lines } = await quiet(() => main([evalDir]));
		assert.equal(code, 0, lines.join('\n'));
	} finally {
		delete process.env.EVAL_CANARY_HOST;
	}
	const { grades } = saved(evalDir).runs[0];
	assert.equal(grades.closed.findings[0].summary, '[]');
	assert.equal(grades.open.findings[0].summary, '[secret]');
});

test('the container changes the grade key of a grader that runs in it, and of no other', () => {
	const container = { image: 'app:1', memory: '4g', cpus: 2, env: {} };
	const target = (imageId?: string, fields: object = container) => ({ baseSha: 'abc', imageId, spec: { dir: '/specs', task: { container: fields } } }) as unknown as Parameters<typeof gradeKey>[0];
	const host = { name: 'review', kind: 'command' as const, command: 'true', timeoutSec: 60, blind: false };
	const inside = { ...host, container: true as const };
	const config = { name: 'baseline', model: 'sonnet' };
	assert.equal(gradeKey(target('sha256:1'), host, 'diff', config), 'bfcedccbbd949ebd89ba6b3840bec00c3723f3f4b771f781d0baf85fa584befb');
	const keys = [gradeKey(target('sha256:1'), host, 'diff', config), gradeKey(target('sha256:1'), inside, 'diff', config), gradeKey(target('sha256:2'), inside, 'diff', config), gradeKey(target('sha256:1', { ...container, memory: '8g' }), inside, 'diff', config)];
	assert.equal(new Set(keys).size, keys.length);
});

// A saved eval whose task has a container, and the calls of the fake docker.
const DOCKER = join(import.meta.dirname, 'fixtures', 'fake-docker.mjs');
async function inContainer(name: string, graders: unknown[], container: object | null, env: Record<string, string> = {}, args: string[] = []) {
	const made = existsSync(join(root, name)) ? { evalDir: join(root, name, 'out', 'e1'), specDir: join(root, name, 'spec') } : await fixture(name, graders);
	const file = join(made.evalDir, 'eval.json');
	const ev = saved(made.evalDir);
	if (container) writeFileSync(file, JSON.stringify({ ...ev, spec: { ...ev.spec, task: { ...ev.spec.task, container: { image: 'app:1', memory: '4g', cpus: 2, env: {}, ...container } } } }));
	const log = join(root, `${name}-docker.log`);
	rmSync(log, { force: true });
	Object.assign(process.env, { FAKE_DOCKER_LOG: log, ...env });
	try {
		const { code, lines } = await quiet(() => main([made.evalDir, '--docker', DOCKER, ...args]));
		const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
		return { ...made, code, lines, calls, checks: calls.filter((call) => call.args.includes('--entrypoint')), grades: saved(made.evalDir).runs[0].grades };
	} finally {
		for (const key of ['FAKE_DOCKER_LOG', ...Object.keys(env)]) delete process.env[key];
	}
}
const inside = (extra: Record<string, unknown> = {}) => ({ name: 'mutation', kind: 'command', command: `test -f "$EVAL_DIFF" && printf '{"findings":[{"severity":"minor","summary":"[%s][%s]"}]}' "$EVAL_CANARY_HOST" "$(cat made 2>/dev/null)"`, timeoutSec: 60, blind: true, container: true, ...extra });

test('a grader with container runs there, with read-only folders and no host variable; the others stay on the host', async () => {
	const host = { ...inside({ name: 'host' }), container: undefined };
	const { code, lines, checks, grades, specDir } = await inContainer('grade-inside', [inside({ samples: 2 }), host], { setup: { command: 'echo check > made', timeoutSec: 60 } }, { EVAL_CANARY_HOST: 'secret' });
	assert.equal(code, 0, lines.join('\n'));
	assert.deepEqual(grades.mutation.findings.map((finding: { summary: string }) => finding.summary), ['[][check]', '[][check]']);
	assert.equal(grades.host.findings[0].summary, '[][]');
	// Two runs with a diff, two samples each.
	assert.equal(checks.length, 4);
	assert.equal(new Set(checks.map((call) => call.args[call.args.indexOf('--name') + 1])).size, 4);
	const mounts: string[] = checks[0].args.filter((arg: string) => arg.startsWith('type=bind'));
	assert.equal(mounts.length, 4);
	assert.ok(mounts[0].endsWith('target=/work'));
	assert.ok(mounts.slice(1).every((mount) => mount.endsWith(',readonly')), mounts.join('\n'));
	assert.ok(mounts.some((mount) => mount.includes(`target=${specDir},`)));
	assert.ok(mounts.some((mount) => mount.includes(`target=${join(import.meta.dirname, 'graders')},`)));
	assert.ok(mounts.some((mount) => mount.includes('.patch,')));
	// Blind: nothing names the config or the run.
	assert.doesNotMatch(JSON.stringify(checks), /zebra|yak/);
});

test('a container grader without task.container, or without its image, stops before any grade', async () => {
	const without = await inContainer('grade-without', [inside()], null);
	assert.equal(without.code, 2);
	assert.match(without.lines.join('\n'), /mutation.*task\.container/);
	assert.equal(without.grades, undefined);
	const missing = await inContainer('grade-missing', [inside()], {}, { FAKE_DOCKER_NO_IMAGE: '1' });
	assert.equal(missing.code, 2);
	assert.match(missing.lines.join('\n'), /app:1 is missing/);
	assert.equal(missing.grades, undefined);
	// A grader that is not selected needs nothing.
	const other = await inContainer('grade-other', [inside(), { ...inside({ name: 'host' }), container: undefined }], null, {}, ['--graders', 'host']);
	assert.equal(other.code, 0, other.lines.join('\n'));
});

test('a failed setup, a hard link and a refusal of Docker are grade errors, and are not cached', async () => {
	const cases = [
		['setup', { setup: { command: 'exit 3', timeoutSec: 60 } }, {}, /setup failed/],
		['link', { setup: { command: 'echo x > l1 && ln l1 l2', timeoutSec: 60 } }, {}, /is a hard link/],
		['refused', {}, { FAKE_DOCKER_CHECK_EXIT: '125' }, /refused by the test/]
	] as const;
	for (const [name, container, env, note] of cases) {
		const { code, grades, evalDir } = await inContainer(`grade-error-${name}`, [inside()], container, env);
		assert.equal(code, 1, name);
		assert.equal(grades.mutation.status, 'error', name);
		assert.match(grades.mutation.note, note, name);
		assert.equal(existsSync(join(evalDir, '..', 'cache', 'grades')), false, name);
	}
});

test('a grade of another image is not reused', async () => {
	assert.equal((await inContainer('grade-image', [inside()], {})).checks.length, 2);
	assert.equal((await inContainer('grade-image', [inside()], {})).checks.length, 0);
	assert.equal((await inContainer('grade-image', [inside()], {}, { FAKE_DOCKER_IMAGE_ID: 'sha256:other' })).checks.length, 2);
});

test('--spec gives its container to the pass, and eval.json keeps its task', async () => {
	const { evalDir, specDir, task } = await fixture('grade-spec', []);
	const spec = join(specDir, 'spec.json');
	writeFileSync(spec, JSON.stringify({ name: 'demo', task: { ...task, container: { image: 'app:1' } }, budget: { perRunUsd: 1, perEvalUsd: 1 }, configs: [{ name: 'zebra-config' }], graders: [inside()] }));
	const { code, lines, checks, grades } = await inContainer('grade-spec', [], null, {}, ['--spec', spec]);
	assert.equal(code, 0, lines.join('\n'));
	assert.equal(checks.length, 2);
	assert.equal(grades.mutation.status, 'ok');
	assert.equal('container' in saved(evalDir).spec.task, false);
	// Without --spec, the saved grader has no container to run in: it does not run on the host.
	assert.equal((await inContainer('grade-spec', [], null)).code, 2);
});

// A grader in the agent image, through grade.ts in its own process: the token leaves the environment of a process once.
const FAKE_TOKEN = 'fake-login-for-tests-0001';
const GRADE = join(import.meta.dirname, 'grade.ts');
async function inAgent(name: string, graders: unknown[], env: Record<string, string> = {}) {
	const made = await fixture(name, graders);
	const log = join(root, `${name}-docker.log`);
	const result = await realExec(process.execPath, [GRADE, made.evalDir, '--docker', DOCKER], { env: { CLAUDE_CODE_OAUTH_TOKEN: '', FAKE_DOCKER_LOG: log, ...env } });
	const calls: { args: string[]; passed?: Record<string, string> }[] = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
	const agents = calls.filter((call) => call.args[0] === 'run' && call.args[1] !== '-d');
	return { ...made, result, calls, agents, grades: saved(made.evalDir).runs[0].grades };
}
const mountsOf = (args: string[]) => args.flatMap((value, index) => (args[index - 1] === '--mount' ? [value] : []));

test('a grader with agentContainer runs in the agent image: clone read-only, proxy of its agent, token by name only', async () => {
	const command = `printf '{"findings":[{"severity":"minor","summary":"[%s][%s][%s][%s][%s]"}]}' "$EVAL_GRADER_CONTAINER" "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" "\${#CLAUDE_CODE_OAUTH_TOKEN}" "$(test -f "$EVAL_DIFF" && echo diff)" "$EVAL_CANARY_HOST"`;
	const { result, calls, agents, grades, specDir } = await inAgent('agent-claude', [{ name: 'review', kind: 'command', command, timeoutSec: 60, blind: true, agentContainer: 'claude' }], { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, EVAL_CANARY_HOST: 'secret' });
	assert.equal(result.code, 0, result.stdout + result.stderr);
	assert.equal(grades.review.status, 'ok');
	assert.equal(grades.review.findings[0].summary, `[claude][1][${FAKE_TOKEN.length}][diff][]`);
	// Two runs with a diff: two grades, each with its own network and proxy.
	assert.equal(agents.length, 2);
	assert.equal(calls.filter((call) => call.args[0] === 'network' && call.args[1] === 'create').length, 2);
	const proxies = calls.filter((call) => call.args[0] === 'run' && call.args[1] === '-d');
	assert.ok(proxies.every((call) => call.args.includes('EVAL_PROXY_ALLOW=api.anthropic.com')), JSON.stringify(proxies));
	for (const { args, passed } of agents) {
		const name = args[args.indexOf('--name') + 1];
		assert.match(args[args.indexOf('--network') + 1], /^eval-grade-[0-9a-f]{8}-net$/);
		const mounts = mountsOf(args);
		assert.ok(mounts.includes(`type=bind,source=${mounts[0].split(',')[1].slice(7)},target=/work,readonly`), mounts.join('\n'));
		assert.ok(mounts.every((mount) => mount.endsWith(',readonly')), mounts.join('\n'));
		assert.ok(mounts.some((mount) => mount.includes(`target=${specDir},`)));
		assert.ok(mounts.some((mount) => mount.includes(`target=${join(import.meta.dirname, 'graders')},`)));
		assert.ok(mounts.some((mount) => mount.endsWith('.patch,readonly')));
		assert.equal(passed?.CLAUDE_CODE_OAUTH_TOKEN, FAKE_TOKEN);
		assert.equal(args.some((value) => value.includes(FAKE_TOKEN)), false);
		assert.ok(calls.some((call) => call.args[0] === 'rm' && call.args.includes(name)), name);
	}
	assert.equal(calls.filter((call) => call.args[0] === 'network' && call.args[1] === 'rm').length, 2);
	// Blind: nothing names the config or the run.
	assert.doesNotMatch(JSON.stringify(calls), /zebra|yak/);
});

test('a Claude grader in the agent image needs the token, and the agent image, before any grade', async () => {
	const grader = { name: 'review', kind: 'command', command: 'true', timeoutSec: 60, blind: true, agentContainer: 'claude' };
	const missing = await inAgent('agent-no-token', [grader]);
	assert.equal(missing.result.code, 2);
	assert.match(missing.result.stderr, /agentContainer "claude" needs CLAUDE_CODE_OAUTH_TOKEN/);
	assert.equal(missing.grades, undefined);
	assert.equal(missing.agents.length, 0);
	const noImage = await inAgent('agent-no-image', [grader], { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, FAKE_DOCKER_NO_IMAGE: '1' });
	assert.equal(noImage.result.code, 2);
	assert.equal(noImage.agents.length, 0);
});

test('a grader that prints the token gets an error grade, the token is redacted everywhere, and nothing is cached', async () => {
	const command = `echo "the token is $CLAUDE_CODE_OAUTH_TOKEN" >&2; printf '{"findings":[{"severity":"minor","summary":"%s"}]}' "$CLAUDE_CODE_OAUTH_TOKEN"`;
	const { result, grades, evalDir } = await inAgent('agent-leak', [{ name: 'review', kind: 'command', command, timeoutSec: 60, blind: true, agentContainer: 'claude' }], { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN });
	assert.equal(result.code, 1);
	assert.equal(grades.review.status, 'error');
	assert.match(grades.review.note, /printed the login token/);
	assert.equal(result.stdout.includes(FAKE_TOKEN) || result.stderr.includes(FAKE_TOKEN), false);
	const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
	const out = join(evalDir, '..');
	for (const file of files(out)) assert.equal(readFileSync(file).includes(FAKE_TOKEN), false, file);
	assert.match(readFileSync(join(evalDir, 'runs', 'zebra-config-1', 'grade-review.log'), 'utf8'), /\[redacted\]/);
	assert.equal(existsSync(join(out, 'cache', 'grades')), false);
});

test('a Codex grader in the agent image gets a copy of the Codex login and no Claude token', async () => {
	const codexHome = join(root, 'agent-codex-home');
	mkdirSync(codexHome, { recursive: true });
	writeFileSync(join(codexHome, 'auth.json'), 'codex-login');
	const command = `printf '{"findings":[{"severity":"minor","summary":"[%s][%s][%s]"}]}' "$EVAL_GRADER_CONTAINER" "\${CLAUDE_CODE_OAUTH_TOKEN:-none}" "$(cat "$HOME/.codex/auth.json")"`;
	const { result, calls, grades } = await inAgent('agent-codex', [{ name: 'codex', kind: 'command', command, timeoutSec: 60, blind: true, agentContainer: 'codex' }], { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, CODEX_HOME: codexHome });
	assert.equal(result.code, 0, result.stdout + result.stderr);
	assert.equal(grades.codex.findings[0].summary, '[codex][none][codex-login]');
	const proxy = calls.find((call) => call.args[0] === 'run' && call.args[1] === '-d')!;
	assert.equal(proxy.args.some((value) => value.includes('api.anthropic.com')), false);
	assert.equal(JSON.stringify(calls).includes(FAKE_TOKEN), false);
});

test('a Codex grader that prints the Codex login gets an error grade, and the login is redacted', async () => {
	const codexHome = join(root, 'agent-codex-leak-home');
	mkdirSync(codexHome, { recursive: true });
	const access = 'codex-access-for-tests-0001';
	writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: access, account_id: 'short' } }));
	const command = `cat "$HOME/.codex/auth.json" >&2; printf '{"findings":[]}'`;
	const { result, grades, evalDir } = await inAgent('agent-codex-leak', [{ name: 'codex', kind: 'command', command, timeoutSec: 60, blind: true, agentContainer: 'codex' }], { CODEX_HOME: codexHome });
	assert.equal(result.code, 1);
	assert.equal(grades.codex.status, 'error');
	assert.match(grades.codex.note, /printed the Codex login/);
	const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
	for (const file of files(join(evalDir, '..'))) assert.equal(readFileSync(file).includes(access), false, file);
	assert.equal(result.stdout.includes(access) || result.stderr.includes(access), false);
});

test('a grader in the agent image that runs past its timeout gets a timeout grade, and its container goes', async () => {
	const { result, grades, calls } = await inAgent('agent-slow', [{ name: 'review', kind: 'command', command: 'sleep 5', timeoutSec: 1, blind: true, agentContainer: 'codex' }]);
	assert.equal(result.code, 0, result.stdout + result.stderr);
	assert.equal(grades.review.status, 'timeout');
	const names = calls.filter((call) => call.args[0] === 'run' && call.args[1] !== '-d').map((call) => call.args[call.args.indexOf('--name') + 1]);
	for (const name of names) assert.ok(calls.some((call) => call.args[0] === 'rm' && call.args.includes(name)), name);
	assert.equal(calls.filter((call) => call.args[0] === 'network' && call.args[1] === 'rm').length, names.length);
});

test('the agent image is in the grade key of a grader with agentContainer, and of no other', () => {
	const target = (agentImage?: string) => ({ baseSha: 'abc', agentImage, spec: { dir: '/specs', task: {} } }) as unknown as Parameters<typeof gradeKey>[0];
	const host = { name: 'review', kind: 'command' as const, command: 'true', timeoutSec: 60, blind: true };
	const inside = { ...host, agentContainer: 'claude' as const };
	assert.equal(gradeKey(target(), host, 'diff', undefined), gradeKey(target('img:1'), host, 'diff', undefined));
	assert.notEqual(gradeKey(target('img:1'), inside, 'diff', undefined), gradeKey(target('img:2'), inside, 'diff', undefined));
	assert.notEqual(gradeKey(target('img:1'), inside, 'diff', undefined), gradeKey(target('img:1'), host, 'diff', undefined));
	assert.throws(() => gradeKey(target(), inside, 'diff', undefined), /needs the agent image/);
});
