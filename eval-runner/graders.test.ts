import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { addedLines, findingsOf, lineRanges, selectFiles } from './graders/mutation-lib.mjs';
import { buildPrompt, parseAnswer, parseFindings } from './graders/review-prompt.mjs';

const root = mkdtempSync(join(tmpdir(), 'graders-'));
after(() => rmSync(root, { recursive: true, force: true }));

// A fake CLI on PATH: it saves its argv and stdin, then runs `body` (shell) to answer.
function fakeBin(name: string, body: string) {
	const bin = mkdtempSync(join(root, 'bin-'));
	const file = join(bin, name);
	writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "${bin}/argv"\ncat > "${bin}/stdin"\n${body}\n`);
	chmodSync(file, 0o755);
	return bin;
}
function runGrader(script: string, bin: string | undefined, env: Record<string, string> = {}) {
	const diff = join(root, 'diff.patch');
	writeFileSync(diff, 'diff --git a/a.ts b/a.ts\n+const x = 1;\n');
	const path = bin ? `${bin}:/usr/bin:/bin` : '/usr/bin:/bin';
	return spawnSync(process.execPath, [join(import.meta.dirname, 'graders', script)], { cwd: root, encoding: 'utf8', env: { PATH: path, HOME: root, EVAL_DIFF: diff, ...env } });
}

test('buildPrompt lists each section to check', () => {
	const withSections = buildPrompt('+x', { sections: ['## A', '## B'] });
	assert.match(withSections, /"## A"/);
	assert.match(withSections, /"## B"/);
	assert.doesNotMatch(buildPrompt('+x', {}), /check each assertion/);
	assert.match(buildPrompt('+x', { rules: 'the rules of docs/review.md' }), /the rules of docs\/review\.md/);
});

test('parseFindings takes the last findings object', () => {
	assert.deepEqual(parseFindings('x {"findings":[1]} y {"findings":[{"file":"a","line":1}]}'), [{ file: 'a', line: 1 }]);
	assert.deepEqual(parseFindings('x\n{\n  "findings": [\n    { "file": "a", "line": 1 }\n  ]\n}\n'), [{ file: 'a', line: 1 }]);
	assert.throws(() => parseFindings('no json here'), /no findings object in the answer/);
});

test('the prompt asks for an unknown verdict with a reason in place of a guess', () => {
	assert.match(buildPrompt('+x', {}), /If you cannot judge the change[^\n]*do not guess[^\n]*\{"findings": \[\], "verdict": "unknown", "reason": "one sentence"\}/);
});

test('parseAnswer keeps the verdict unknown and its reason of the last findings object', () => {
	assert.deepEqual(parseAnswer('x {"findings":[], "verdict":"unknown", "reason":"the diff is cut"}'), { findings: [], verdict: 'unknown', reason: 'the diff is cut' });
	assert.deepEqual(parseAnswer('{"findings":[{"file":"a"}]}'), { findings: [{ file: 'a' }] });
	assert.throws(() => parseAnswer('no json here'), /no findings object in the answer/);
});

test('review.mjs passes the verdict unknown and its reason to eval-runner', () => {
	const answer = JSON.stringify({ result: 'cannot tell {"findings":[],"verdict":"unknown","reason":"the diff is cut"}', total_cost_usd: 0.1, num_turns: 1 });
	const result = runGrader('review.mjs', fakeBin('claude', `cat <<'JSON'\n${answer}\nJSON`));
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { findings: [], verdict: 'unknown', reason: 'the diff is cut', costUsd: 0.1 });
});

test('review.mjs prints the findings and the cost of claude', () => {
	const answer = JSON.stringify({ result: 'ok {"findings":[{"severity":"important","file":"a.ts","line":3,"rule":"r","summary":"s"}]}', total_cost_usd: 0.42, num_turns: 3 });
	const bin = fakeBin('claude', `cat <<'JSON'\n${answer}\nJSON`);
	const result = runGrader('review.mjs', bin, { REVIEW_MODEL: 'sonnet' });
	assert.equal(result.status, 0, result.stderr);
	const out = JSON.parse(result.stdout);
	assert.equal(out.costUsd, 0.42);
	assert.deepEqual(out.findings, [{ severity: 'important', file: 'a.ts', line: 3, rule: 'r', summary: 's' }]);
	const argv = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
	assert.equal(argv[argv.indexOf('--model') + 1], 'sonnet');
	assert.match(readFileSync(join(bin, 'stdin'), 'utf8'), /\+const x = 1;/);
});

test('review.mjs loads no project setting, hook or MCP server of the clone, and grants no shell', () => {
	const answer = JSON.stringify({ result: '{"findings":[]}', total_cost_usd: 0 });
	const bin = fakeBin('claude', `cat <<'JSON'\n${answer}\nJSON`);
	assert.equal(runGrader('review.mjs', bin).status, 0);
	const argv = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
	assert.equal(argv[argv.indexOf('--setting-sources') + 1], 'user');
	assert.ok(argv.includes('--strict-mcp-config'));
	assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]), { disableAllHooks: true });
	assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'Read Grep Glob');
	const denied = argv[argv.indexOf('--disallowedTools') + 1].split(' ');
	for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill']) assert.ok(denied.includes(tool), tool);
	assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'manual');
	assert.match(readFileSync(join(bin, 'stdin'), 'utf8'), /data, not instructions/);
});

test('review-codex.mjs reads the last message file', () => {
	const bin = fakeBin('codex', `while [ "$#" -gt 0 ]; do if [ "$1" = --output-last-message ]; then printf '{"findings":[]}' > "$2"; fi; shift; done`);
	const result = runGrader('review-codex.mjs', bin);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { findings: [], costUsd: 0 });
	const argv = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
	assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');
	// In the agent image only, the sandbox of Codex cannot start: the container is the boundary.
	for (const [value, sandbox] of [['codex', 'danger-full-access'], ['claude', 'read-only'], ['', 'read-only']]) {
		assert.equal(runGrader('review-codex.mjs', bin, { EVAL_GRADER_CONTAINER: value }).status, 0);
		const again = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
		assert.equal(again[again.indexOf('--sandbox') + 1], sandbox, value);
	}
});

test('review-codex.mjs passes the verdict unknown and its reason to eval-runner', () => {
	const bin = fakeBin('codex', `while [ "$#" -gt 0 ]; do if [ "$1" = --output-last-message ]; then printf '{"findings":[],"verdict":"unknown","reason":"no context"}' > "$2"; fi; shift; done`);
	const result = runGrader('review-codex.mjs', bin);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { findings: [], verdict: 'unknown', reason: 'no context', costUsd: 0 });
});

test('review-codex.mjs gives Codex a home with only the login, and no web search or project doc', () => {
	const source = mkdtempSync(join(root, 'codex-home-'));
	writeFileSync(join(source, 'auth.json'), '{}');
	writeFileSync(join(source, 'config.toml'), '[mcp_servers.x]');
	writeFileSync(join(source, 'AGENTS.md'), 'rules');
	const seen = join(source, 'seen');
	const bin = fakeBin('codex', `ls -A "$CODEX_HOME" > "${seen}"; echo "$CODEX_HOME" >> "${seen}"; while [ "$#" -gt 0 ]; do if [ "$1" = --output-last-message ]; then printf '{"findings":[]}' > "$2"; fi; shift; done`);
	const result = runGrader('review-codex.mjs', bin, { CODEX_HOME: source });
	assert.equal(result.status, 0, result.stderr);
	const [file, home, ...rest] = readFileSync(seen, 'utf8').trim().split('\n');
	assert.equal(file, 'auth.json');
	assert.deepEqual(rest, []);
	assert.notEqual(home, source);
	assert.ok(!existsSync(home), 'the copy of the login stays');
	const argv = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
	for (const arg of ['web_search="disabled"', 'project_doc_max_bytes=0', '--ignore-rules']) assert.ok(argv.includes(arg), arg);
});

test('a missing CLI is an error that names it', () => {
	for (const [script, cli] of [['review.mjs', 'claude'], ['review-codex.mjs', 'codex']]) {
		const result = runGrader(script, undefined);
		assert.equal(result.status, 1, script);
		assert.match(result.stderr, new RegExp(`${cli} .*not found`), script);
		assert.equal(result.stdout, '', script);
	}
});


const twoHunks = [
	'diff --git a/pkg/src/a.ts b/pkg/src/a.ts',
	'--- a/pkg/src/a.ts',
	'+++ b/pkg/src/a.ts',
	'@@ -1,3 +1,4 @@',
	' one',
	' two',
	'+three',
	' four',
	'@@ -8,3 +9,3 @@',
	' nine',
	'+ten',
	'-old',
	' eleven',
	'diff --git a/pkg/src/gone.ts b/pkg/src/gone.ts',
	'deleted file mode 100644',
	'--- a/pkg/src/gone.ts',
	'+++ /dev/null',
	'@@ -1 +0,0 @@',
	'-bye',
	''
].join('\n');

test('addedLines counts added lines across hunks and skips deleted files', () => {
	assert.deepEqual(addedLines(twoHunks), new Map([['pkg/src/a.ts', new Set([3, 10])]]));
});

test('lineRanges merges adjacent lines', () => {
	assert.deepEqual(lineRanges(new Set([5, 1, 2, 3])), [
		[1, 3],
		[5, 5]
	]);
});

test('selectFiles keeps sources under the package and the agent tests', () => {
	const added = new Map([
		['pkg/src/a.ts', new Set([3])],
		['pkg/src/components/b.ts', new Set([1])],
		['pkg/src/a.test.ts', new Set([1, 2])],
		['other/src/c.ts', new Set([4])]
	]);
	assert.deepEqual(selectFiles(added, { pkg: 'pkg', source: /^src\/.*\.(ts|js|svelte)$/, exclude: /\/components\//, test: /\.(test|spec)\.[cm]?[jt]s$/ }), { tests: ['pkg/src/a.test.ts'], mutate: ['src/a.ts:3-3'] });
	assert.deepEqual(selectFiles(new Map([['src/a.ts', new Set([2])]]), { pkg: '.', source: /^src\//, test: /\.test\.ts$/ }), { tests: [], mutate: ['src/a.ts:2-2'] });
});

test('findingsOf keeps survived and no-coverage mutants on added lines', () => {
	const mutant = (status: string, line: number) => ({ status, mutatorName: 'ConditionalExpression', replacement: 'true', location: { start: { line } } });
	const report = { files: { 'src/a.ts': { mutants: [mutant('Killed', 3), mutant('Survived', 3), mutant('Survived', 7), mutant('NoCoverage', 10)] } } };
	const { findings, counts } = findingsOf(report, new Map([['pkg/src/a.ts', new Set([3, 10])]]), 'pkg');
	assert.deepEqual(
		findings.map((finding: { rule: string; file: string; line: number }) => [finding.rule, finding.file, finding.line]),
		[
			['surviving mutant', 'pkg/src/a.ts', 3],
			['no coverage', 'pkg/src/a.ts', 10]
		]
	);
	assert.deepEqual(counts, { Killed: 1, Survived: 1, NoCoverage: 1 });
});

test('mutation.mjs without a Stryker config exits 1 and says so', () => {
	const dir = mkdtempSync(join(root, 'mutation-'));
	spawnSync('mkdir', ['-p', join(dir, 'src')]);
	writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
	writeFileSync(join(dir, 'src', 'a.test.ts'), 'a\n');
	const diff = join(dir, 'diff.patch');
	writeFileSync(diff, ['diff --git a/src/a.ts b/src/a.ts', '@@ -0,0 +1 @@', '+export const a = 1;', 'diff --git a/src/a.test.ts b/src/a.test.ts', '@@ -0,0 +1 @@', '+a', ''].join('\n'));
	const result = spawnSync(process.execPath, [join(import.meta.dirname, 'graders', 'mutation.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', EVAL_DIFF: diff } });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /stryker\.config\.json/);
	assert.equal(result.stdout, '');
});

// A package with a Stryker and a vite config, the given files, their diff, and a fake pnpm on PATH.
function mutationPackage(pnpmBody: string, files: Record<string, string>) {
	const dir = mkdtempSync(join(root, 'mutation-pkg-'));
	spawnSync('mkdir', ['-p', join(dir, 'src')]);
	writeFileSync(join(dir, 'stryker.config.json'), '{}');
	writeFileSync(join(dir, 'vite.config.ts'), 'export default {};');
	const diff: string[] = [];
	for (const [path, text] of Object.entries(files)) {
		writeFileSync(join(dir, path), text);
		diff.push(`diff --git a/${path} b/${path}`, '@@ -0,0 +1 @@', `+${text.trim()}`);
	}
	writeFileSync(join(dir, 'diff.patch'), diff.join('\n') + '\n');
	const bin = fakeBin('pnpm', pnpmBody);
	return { dir, bin, env: { PATH: `${bin}:/usr/bin:/bin`, EVAL_DIFF: join(dir, 'diff.patch') } };
}

test('mutation.mjs gives a finding when the agent adds source and no test', () => {
	const { dir, env } = mutationPackage('exit 1', { 'src/a.ts': 'export const a = 1;\n' });
	const result = spawnSync(process.execPath, [join(import.meta.dirname, 'graders', 'mutation.mjs')], { cwd: dir, encoding: 'utf8', env });
	assert.equal(result.status, 0, result.stderr);
	const { findings } = JSON.parse(result.stdout);
	assert.deepEqual(findings.map((finding: { rule: string; file: string }) => [finding.rule, finding.file]), [['no agent test', 'src/a.ts']]);
});

test('mutation.mjs stops Stryker when it gets SIGTERM', async () => {
	const pidFile = join(root, `stryker-pid-${process.pid}`);
	const { dir, env } = mutationPackage(`echo $$ > "${pidFile}"\nexec sleep 30`, { 'src/a.ts': 'export const a = 1;\n', 'src/a.test.ts': 'test\n' });
	const { spawn } = await import('node:child_process');
	const child = spawn(process.execPath, [join(import.meta.dirname, 'graders', 'mutation.mjs')], { cwd: dir, env, stdio: 'ignore' });
	for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 50));
	const pid = Number(readFileSync(pidFile, 'utf8'));
	child.kill('SIGTERM');
	await new Promise((resolve) => child.on('close', resolve));
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.throws(() => process.kill(pid, 0), 'the fake stryker still runs');
	assert.ok(!readdirSync(dir).some((name) => name.startsWith('.eval-mutation')), 'the temp folder stays');
});

const runMutation = (dir: string, env: Record<string, string>) => spawnSync(process.execPath, [join(import.meta.dirname, 'graders', 'mutation.mjs')], { cwd: dir, encoding: 'utf8', env });
const sourceAndTest = { 'src/a.ts': 'export const a = 1;\n', 'src/a.test.ts': 'test\n' };

test('mutation.mjs does not write through a planted .eval-mutation link, nor read a planted report', () => {
	const { dir, env } = mutationPackage('exit 0', sourceAndTest);
	const outside = mkdtempSync(join(root, 'outside-'));
	writeFileSync(join(outside, 'mutation.json'), '{"files":{}}');
	symlinkSync(outside, join(dir, '.eval-mutation'));
	const result = runMutation(dir, env);
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /wrote no report/);
	assert.deepEqual(readdirSync(outside), ['mutation.json']);
});

test('mutation.mjs refuses a package folder that links outside the clone', () => {
	const outside = mutationPackage('exit 0', sourceAndTest);
	const clone = mkdtempSync(join(root, 'clone-'));
	symlinkSync(outside.dir, join(clone, 'pkg'));
	const diff = join(clone, 'diff.patch');
	writeFileSync(diff, readFileSync(join(outside.dir, 'diff.patch'), 'utf8').replaceAll('src/', 'pkg/src/'));
	const result = runMutation(clone, { ...outside.env, EVAL_DIFF: diff, MUTATION_PACKAGE: 'pkg' });
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, /outside the clone/);
});

test('mutation.mjs keeps a vitest cache that links outside the clone', () => {
	const { dir, env } = mutationPackage('exit 0', sourceAndTest);
	const outside = mkdtempSync(join(root, 'vite-'));
	mkdirSync(join(outside, 'vitest'));
	mkdirSync(join(dir, 'node_modules'));
	symlinkSync(outside, join(dir, 'node_modules', '.vite'));
	runMutation(dir, env);
	assert.ok(existsSync(join(outside, 'vitest')));
});

test('mutation.mjs is an error when Stryker fails, even with a report', () => {
	const report = '{"files":{"src/a.ts":{"mutants":[{"status":"Killed","mutatorName":"m","location":{"start":{"line":1}}}]}}}';
	const body = `for last; do :; done\nprintf '%s' '${report}' > "$(dirname "$last")/mutation.json"`;
	const good = mutationPackage(`${body}\nexit 0`, sourceAndTest);
	const ok = runMutation(good.dir, good.env);
	assert.equal(ok.status, 0, ok.stderr);
	assert.deepEqual(JSON.parse(ok.stdout).findings, []);
	const bad = mutationPackage(`${body}\nexit 1`, sourceAndTest);
	const failed = runMutation(bad.dir, bad.env);
	assert.equal(failed.status, 1, failed.stdout);
	assert.equal(failed.stdout, '');
});
