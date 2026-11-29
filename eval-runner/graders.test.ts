import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { buildPrompt, parseFindings } from './graders/review-prompt.mjs';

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
	assert.throws(() => parseFindings('no json here'), /no findings object in the answer/);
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

test('review-codex.mjs reads the last message file', () => {
	const bin = fakeBin('codex', `while [ "$#" -gt 0 ]; do if [ "$1" = --output-last-message ]; then printf '{"findings":[]}' > "$2"; fi; shift; done`);
	const result = runGrader('review-codex.mjs', bin);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { findings: [], costUsd: 0 });
	const argv = readFileSync(join(bin, 'argv'), 'utf8').split('\n');
	assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');
});

test('a missing CLI is an error that names it', () => {
	for (const [script, cli] of [['review.mjs', 'claude'], ['review-codex.mjs', 'codex']]) {
		const result = runGrader(script, undefined);
		assert.equal(result.status, 1, script);
		assert.match(result.stderr, new RegExp(`${cli} .*not found`), script);
		assert.equal(result.stdout, '', script);
	}
});
