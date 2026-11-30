#!/usr/bin/env node
// Mutation grader for eval-runner: Stryker mutates the lines the agent added, and runs only the tests the agent added or
// changed. A mutant that survives, or that no test covers, is a finding. No network, no model call: costUsd is 0.
// Needs a package that runs its tests with vitest and has a Stryker config; the clone has its node_modules installed.
// Env: EVAL_DIFF (set by eval-runner), MUTATION_PACKAGE (default "."), MUTATION_SOURCE (regex on the path relative to
// the package, default ^src/.*\.(ts|js|svelte)$), MUTATION_EXCLUDE (regex, optional), MUTATION_TEST (regex, default
// \.(test|spec)\.[cm]?[jt]s$), MUTATION_STRYKER_CONFIG (default stryker.config.json), MUTATION_VITE_CONFIG (default
// vite.config.ts), MUTATION_TIMEOUT_SEC (default 900).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';

import { addedLines, findingsOf, inPackage, selectFiles } from './mutation-lib.mjs';

const env = process.env;
const log = (text) => process.stderr.write(`[mutation] ${text}\n`);
const fail = (text) => {
	log(text);
	process.exit(1);
};
const out = (findings) => process.stdout.write(`${JSON.stringify({ findings, costUsd: 0 })}\n`);
const regex = (name, fallback) => {
	try {
		return env[name] ? new RegExp(env[name]) : fallback;
	} catch (error) {
		return fail(`${name} is not a valid regular expression: ${error.message}`);
	}
};

if (!env.EVAL_DIFF) fail('EVAL_DIFF is not set: eval-runner sets it when it runs a grader.');
const pkg = (env.MUTATION_PACKAGE || '.').replace(/\/+$/, '');
const strykerConfig = env.MUTATION_STRYKER_CONFIG || 'stryker.config.json';
const viteConfig = env.MUTATION_VITE_CONFIG || 'vite.config.ts';
const timeoutSec = Number(env.MUTATION_TIMEOUT_SEC) > 0 ? Number(env.MUTATION_TIMEOUT_SEC) : 900;
const pkgDir = join(process.cwd(), pkg);
// The clone is untrusted: a folder of it can be a link to a folder of the host.
const inClone = (path) => `${realpathSync(path)}${sep}`.startsWith(`${realpathSync(process.cwd())}${sep}`);
if (!existsSync(pkgDir)) fail(`MUTATION_PACKAGE: ${pkg} does not exist in the clone.`);
if (!inClone(pkgDir)) fail(`MUTATION_PACKAGE: ${pkg} is outside the clone.`);

const added = addedLines(readFileSync(env.EVAL_DIFF, 'utf8'));
const selected = selectFiles(added, { pkg, source: regex('MUTATION_SOURCE', /^src\/.*\.(ts|js|svelte)$/), exclude: regex('MUTATION_EXCLUDE', undefined), test: regex('MUTATION_TEST', /\.(test|spec)\.[cm]?[jt]s$/) });
const tests = selected.tests.filter((file) => existsSync(file));
const mutate = selected.mutate.filter((entry) => existsSync(join(pkgDir, entry.replace(/:\d+-\d+$/, ''))));
if (!mutate.length) {
	log('no mutable source');
	out([]);
	process.exit(0);
}
if (!existsSync(join(pkgDir, strykerConfig))) fail(`${join(pkg, strykerConfig)} does not exist. The mutation grader needs a Stryker config in the package (set MUTATION_PACKAGE and MUTATION_STRYKER_CONFIG).`);
if (!existsSync(join(pkgDir, viteConfig))) fail(`${join(pkg, viteConfig)} does not exist. The mutation grader runs the tests with vitest (set MUTATION_VITE_CONFIG).`);
// Source with no agent test: every added line is uncovered. One finding per file, without a Stryker run.
if (!tests.length) {
	log('no agent test');
	const files = [...new Set(mutate.map((entry) => entry.replace(/:\d+-\d+$/, '')))];
	out(files.map((relative) => ({ severity: 'important', rule: 'no agent test', file: pkg === '.' ? relative : `${pkg}/${relative}`, line: Number(/:(\d+)-/.exec(mutate.find((entry) => entry.startsWith(`${relative}:`)))[1]), summary: 'The diff adds source lines and no test that runs them.' })));
	process.exit(0);
}

// A new folder with a random name: the agent cannot put a link or a report there before the run.
const tmpDir = mkdtempSync(join(pkgDir, '.eval-mutation-'));
const TMP = basename(tmpDir);
const reportRel = `${TMP}/mutation.json`;
const cleanup = () => {
	for (const path of [tmpDir, join(pkgDir, '.stryker-tmp'), join(pkgDir, 'reports')]) rmSync(path, { recursive: true, force: true });
};

// process.exit skips a finally block: the exit handler removes the temp files on every path.
process.on('exit', cleanup);
// Stryker runs in its own process group: an outer kill (the grader timeout, Ctrl-C) must stop it too.
let stryker;
for (const signal of ['SIGTERM', 'SIGINT']) {
	process.on(signal, () => {
		try {
			if (stryker) process.kill(-stryker.pid, 'SIGKILL');
		} catch {}
		process.exit(signal === 'SIGTERM' ? 143 : 130);
	});
}
{
	const base = JSON.parse(readFileSync(join(pkgDir, strykerConfig), 'utf8'));
	const include = tests.map((file) => inPackage(file, pkg));
	writeFileSync(join(tmpDir, 'vite.config.ts'), `import base from '../${viteConfig}';\nconst b: any = base;\nexport default { ...b, test: { ...b.test, include: ${JSON.stringify(include)} } };\n`);
	// No break threshold: a low score exits 0, so any other exit code is an error.
	const config = { ...base, thresholds: { ...base.thresholds, break: null }, vitest: { configFile: `${TMP}/vite.config.ts`, related: false }, mutate, incremental: false, ignoreStatic: true, concurrency: 1, timeoutMS: 20000, reporters: ['clear-text', 'json'], jsonReporter: { fileName: reportRel } };
	delete config.incrementalFile;
	delete config.htmlReporter;
	writeFileSync(join(tmpDir, 'stryker.config.json'), JSON.stringify(config, null, 1));
	// A stale vitest cache gives ENOTEMPTY.
	const viteCache = join(pkgDir, 'node_modules/.vite');
	if (existsSync(viteCache) && inClone(viteCache)) rmSync(join(viteCache, 'vitest'), { recursive: true, force: true });
	log(`tests: ${tests.join(', ')}`);
	log(`mutate: ${mutate.join(', ')}`);

	const started = Date.now();
	const result = await new Promise((resolve) => {
		const child = (stryker = spawn('pnpm', ['exec', 'stryker', 'run', '--force', `${TMP}/stryker.config.json`], { cwd: pkgDir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, CI: 'true' } }));
		let tail = '';
		const keep = (chunk) => {
			tail = (tail + chunk).slice(-4000);
		};
		child.stdout.on('data', keep);
		child.stderr.on('data', keep);
		child.on('error', (error) => resolve({ code: null, timedOut: false, tail: error.code === 'ENOENT' ? 'pnpm is not found on PATH.' : error.message }));
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				process.kill(-child.pid, 'SIGKILL');
			} catch {}
		}, timeoutSec * 1000);
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ code, timedOut, tail });
		});
	});
	const wall = Math.round((Date.now() - started) / 1000);
	const reportFile = join(pkgDir, reportRel);
	if (result.timedOut) fail(`stryker timed out after ${timeoutSec} s`);
	if (!existsSync(reportFile)) fail(`stryker wrote no report (exit ${result.code}) after ${wall} s: ${result.tail.trim().slice(-600)}`);
	const { findings, counts } = findingsOf(JSON.parse(readFileSync(reportFile, 'utf8')), added, pkg);
	const total = Object.values(counts).reduce((a, b) => a + b, 0);
	const killed = (counts.Killed ?? 0) + (counts.Timeout ?? 0);
	log(`score ${total ? ((100 * killed) / total).toFixed(1) : 'n/a'}% (${killed}/${total}) ${JSON.stringify(counts)} in ${wall} s, stryker exit ${result.code}`);
	if (result.code !== 0) fail(`stryker failed (exit ${result.code}): ${result.tail.trim().slice(-600)}`);
	out(findings);
}
