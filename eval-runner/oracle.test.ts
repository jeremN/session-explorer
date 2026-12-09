import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { realExec } from './exec.ts';
import { main } from './oracle.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-oracle-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

async function git(cwd: string, ...args: string[]) {
	const result = await realExec('git', ['-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args], { cwd });
	assert.equal(result.code, 0, result.stderr);
	return result.stdout.trim();
}

// A repo where the check passes when answer.txt says 42. The base says `start`. The oracle patch writes `fixed`.
async function fixture(name: string, { start = '0', fixed = '42', check = 'grep -qx 42 answer.txt', oracle = true, hidden = false } = {}) {
	const dir = join(root, name);
	const repo = join(dir, 'repo');
	mkdirSync(repo, { recursive: true });
	await git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'answer.txt'), `${start}\n`);
	if (!hidden) writeFileSync(join(repo, 'check.sh'), `${check}\n`);
	await git(repo, 'add', '-A');
	await git(repo, 'commit', '-q', '-m', 'base');
	const base = await git(repo, 'rev-parse', 'HEAD');
	let hiddenTests: { commit: string; paths: string[] } | undefined;
	if (hidden) {
		writeFileSync(join(repo, 'check.sh'), `${check}\n`);
		await git(repo, 'add', '-A');
		await git(repo, 'commit', '-q', '-m', 'hidden test');
		hiddenTests = { commit: await git(repo, 'rev-parse', 'HEAD'), paths: ['check.sh'] };
	}
	writeFileSync(join(dir, 'oracle.patch'), `diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-${start}\n+${fixed}\n`);
	const spec = { name, task: { repo: 'repo', base, prompt: 'Make it 42.', acceptance: { command: 'sh check.sh', timeoutSec: 30, infraExitCode: 75 }, ...(hiddenTests ? { hiddenTests } : {}), ...(oracle ? { oracle: 'oracle.patch' } : {}) }, configs: [{ name: 'bare' }], budget: { perRunUsd: 1, perEvalUsd: 1 } };
	writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec));
	return join(dir, 'spec.json');
}

async function oracle(specPath: string) {
	const lines: string[] = [];
	const code = await main([specPath], realExec, (line) => lines.push(line));
	return { code, lines };
}

test('a sound task: the check fails at the base and passes with the oracle, hidden tests included', async () => {
	const { code, lines } = await oracle(await fixture('sound', { hidden: true }));
	assert.equal(code, 0, lines.join('\n'));
	assert.match(lines[0], /^OK +the check fails at the base: failed \(exit 1\)/);
	assert.match(lines[1], /^OK +the check passes with the oracle: passed/);
	assert.match(lines[2], /^Logs: /);
});

test('a check that passes at the base measures nothing', async () => {
	const { code, lines } = await oracle(await fixture('passes', { start: '42', fixed: '43', check: 'true' }));
	assert.equal(code, 1);
	assert.match(lines[0], /^WRONG +the check fails at the base: passed/);
	assert.match(lines[1], /^OK +the check passes with the oracle/);
});

test('a check that fails with the oracle is broken', async () => {
	const { code, lines } = await oracle(await fixture('broken', { fixed: '41' }));
	assert.equal(code, 1);
	assert.match(lines[0], /^OK /);
	assert.match(lines[1], /^WRONG +the check passes with the oracle: failed \(exit 1\)/);
});

test('an infra failure gives no verdict, and the oracle side does not run', async () => {
	const { code, lines } = await oracle(await fixture('infra', { check: 'exit 75' }));
	assert.equal(code, 1);
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^NO VERDICT +the check fails at the base: check failed \(infra\)/);
});

test('no oracle, an oracle file that does not exist, or no spec: exit 2', async () => {
	const errors: string[] = [];
	const error = console.error;
	console.error = (line: string) => errors.push(line);
	try {
		assert.equal((await oracle(await fixture('none', { oracle: false }))).code, 2);
		assert.match(errors.at(-1) ?? '', /spec\.task\.oracle: not set/);
		const missing = await fixture('missing');
		rmSync(join(root, 'missing', 'oracle.patch'));
		assert.equal((await oracle(missing)).code, 2);
		assert.match(errors.at(-1) ?? '', /spec\.task\.oracle: cannot read/);
		assert.equal(await main([]), 2);
		assert.equal(await main([join(root, 'nothing.json')]), 2);
	} finally {
		console.error = error;
	}
});
