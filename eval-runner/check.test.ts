import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { changedManifest, runCheck } from './check.ts';
import { realExec } from './exec.ts';

const RUN = join(import.meta.dirname, 'run.ts');
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
const DOCKER = join(import.meta.dirname, 'fixtures', 'fake-docker.mjs');
let root: string;
let repo: string;
let tmp: string;
let projects: string;

const git = async (...args: string[]) => {
	const result = await realExec('git', ['-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args], { cwd: repo });
	assert.equal(result.code, 0, result.stderr);
};
before(async () => {
	root = mkdtempSync(join(tmpdir(), 'eval-check-test-'));
	[repo, tmp, projects] = ['repo', 'tmp', 'projects'].map((name) => {
		mkdirSync(join(root, name));
		return join(root, name);
	});
	mkdirSync(join(root, 'specs'));
	await git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, '.gitignore'), 'deps/\n');
	writeFileSync(join(repo, 'a.txt'), 'one\n');
	await git('add', '-A');
	await git('commit', '-q', '-m', 'init');
});
after(() => rmSync(root, { recursive: true, force: true }));

// One run with the fake agent and the fake docker. The fake agent adds a line to agent-output.txt.
async function runSpec(name: string, task: Record<string, unknown>, { env = {}, args = [], container = { image: 'app:1' } }: { env?: Record<string, string>; args?: string[]; container?: object | null } = {}) {
	const path = join(root, 'specs', `${name}.json`);
	const full = { repo, prompt: 'x', timeoutSec: 60, acceptance: { command: 'true' }, ...(container ? { container } : {}), ...task };
	writeFileSync(path, JSON.stringify({ name, task: full, budget: { perRunUsd: 1, perEvalUsd: 6 }, runs: 1, configs: [{ name: 'baseline' }] }));
	const out = join(root, `out-${name}`);
	const log = join(root, `${name}.docker.log`);
	const result = await realExec(process.execPath, [RUN, path, '--out', out, '--claude', FAKE, '--docker', DOCKER, ...args], { env: { EVAL_RUNNER_PROJECTS_DIR: projects, TMPDIR: tmp, FAKE_DOCKER_LOG: log, ...env }, timeoutMs: 60_000 });
	const dir = existsSync(out) ? join(out, readdirSync(out).find((entry) => entry.startsWith('2'))!) : undefined;
	const saved = dir && existsSync(join(dir, 'eval.json')) ? JSON.parse(readFileSync(join(dir, 'eval.json'), 'utf8')) : undefined;
	const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
	return { result, out, dir, saved, run: saved?.runs[0], runs: calls.filter((call) => call.args[0] === 'run'), calls };
}

test('the check runs in a container, in a new clone with the diff, with no host variable', async () => {
	const task = { setup: { command: 'mkdir -p deps && echo agent > deps/marker' }, acceptance: { command: 'grep -q "agent was here" agent-output.txt && cat deps/marker && echo "[$EVAL_CANARY_HOST][$MODE][$HOME]"' } };
	const { result, dir, run, runs, saved } = await runSpec('inside', task, { env: { EVAL_CANARY_HOST: 'secret' }, container: { image: 'app:1', env: { MODE: 'check' }, setup: { command: 'mkdir -p deps && echo check > deps/marker' } } });
	assert.equal(result.code, 0, result.stderr);
	assert.equal(run.acceptance.passed, true);
	// container.setup made the clone of the check, so nothing of the clone of the agent is in it.
	assert.equal(readFileSync(join(dir!, 'runs', 'baseline-1', 'acceptance.log'), 'utf8'), 'check\n[][check][/home/agent]\n');
	assert.equal(runs.length, 1);
	assert.ok(runs[0].args.includes('sha256:fake'));
	assert.equal(saved.checkImage, 'sha256:fake');
	const mounts = runs[0].args.filter((arg: string) => arg.startsWith('type=bind'));
	assert.equal(mounts.length, 2);
	assert.ok(mounts[1].endsWith(`target=${join(root, 'specs')},readonly`));
	assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('eval-check-')), []);
});

test('without task.container the check runs on the host and docker is not called', async () => {
	const { run, calls } = await runSpec('host', {}, { container: null });
	assert.equal(run.acceptance.passed, true);
	assert.deepEqual(calls, []);
});

test('a failed setup, a hard link and a refusal of Docker are infra, and the run keeps its status', async () => {
	const cases = [
		['setup', { image: 'app:1', setup: { command: 'exit 3' } }, {}, /setup failed/],
		['link', { image: 'app:1', setup: { command: 'mkdir deps && echo x > deps/a && ln deps/a deps/b' } }, {}, /deps.* is a hard link/],
		['dirty', { image: 'app:1', setup: { command: 'echo two >> a.txt' } }, {}, /not the diff of the run/],
		['refused', { image: 'app:1' }, { FAKE_DOCKER_CHECK_EXIT: '125' }, /refused by the test/]
	] as const;
	for (const [name, container, env, note] of cases) {
		const { run, runs } = await runSpec(`infra-${name}`, {}, { container, env });
		assert.equal(run.status, 'ok', name);
		assert.deepEqual([run.acceptance.passed, run.acceptance.infra, run.acceptance.exitCode], [false, true, null], name);
		assert.match(run.acceptance.note, note, name);
		// No container starts on a clone that is not right.
		assert.equal(runs.length, name === 'refused' ? 1 : 0, name);
	}
});

test('a failed check is a failure, and a check that Docker killed says so', async () => {
	// A check that ran no test can be a wrong image. The note says so, and the result stays a failure.
	const failed = await runSpec('failed', { acceptance: { command: 'echo "cannot fetch pnpm"; exit 1' } });
	assert.deepEqual([failed.run.acceptance.passed, failed.run.acceptance.infra, failed.run.acceptance.exitCode], [false, undefined, 1]);
	assert.match(failed.run.acceptance.note, /no test was counted.*image/);
	assert.match(failed.result.stdout, /baseline-1 .*check failed \(no test was counted/);
	const tested = await runSpec('failed-tests', { acceptance: { command: "printf '      Tests  1 failed | 2 passed (3)\\n'; exit 1" } });
	assert.deepEqual([tested.run.acceptance.tests, tested.run.acceptance.note], [{ passed: 2, total: 3 }, undefined]);
	// On the host, and for a check that passed or was killed, there is no such note.
	const onHost = await runSpec('failed-host', { acceptance: { command: 'exit 1' } }, { container: null });
	assert.equal(onHost.run.acceptance.note, undefined);
	const slow = await runSpec('slow', { acceptance: { command: 'sleep 20', timeoutSec: 1 } });
	assert.deepEqual([slow.run.acceptance.timedOut, slow.run.acceptance.note], [true, undefined]);
	const killed = await runSpec('killed', { acceptance: { command: 'exit 137' } });
	assert.match(killed.run.acceptance.note, /out of memory/);
	assert.equal(killed.run.acceptance.infra, undefined);
});

test('a missing image or a silent Docker stops the eval before the agent, also with --dry-run', async () => {
	for (const [name, args] of [['missing', []], ['missing-dry', ['--dry-run']]] as const) {
		const { result, saved } = await runSpec(name, {}, { args: [...args], env: { FAKE_DOCKER_NO_IMAGE: '1' } });
		assert.equal(result.code, 2);
		assert.match(result.stderr, /app:1 is missing/);
		assert.equal(saved, undefined);
	}
	const down = await runSpec('down', {}, { env: { FAKE_DOCKER_NO_IMAGE: '1', FAKE_DOCKER_DOWN: '1' } });
	assert.equal(down.result.code, 2);
	assert.match(down.result.stderr, /Docker does not answer/);
	const dry = await runSpec('dry-ok', {}, { args: ['--dry-run'] });
	assert.equal(dry.result.code, 0, dry.result.stderr);
	assert.deepEqual(dry.runs, []);
});

test('a rebuilt image gives new runs, the same image reuses them', async () => {
	const first = await runSpec('cached', {});
	assert.equal(first.runs.length, 1);
	const planned = async (id: string) => (await runSpec('cached', {}, { args: ['--dry-run'], env: { FAKE_DOCKER_IMAGE_ID: id } })).result.stdout;
	assert.match(await planned('sha256:fake'), /0 runs \(.*1 from the cache/);
	assert.match(await planned('sha256:other'), /1 runs \(.*0 from the cache/);
});

test('runCheck refuses a task.container with no image id: it never falls back to the host', async () => {
	const task = { repo, base: 'HEAD', prompt: 'x', timeoutSec: 60, acceptance: { command: 'touch ran-on-host', timeoutSec: 5 }, container: { image: 'app:1', memory: '4g', cpus: 2, env: {} } };
	const clone = mkdtempSync(join(root, 'clone-'));
	await assert.rejects(runCheck(realExec, task, join(root, 'specs'), clone, clone), /image id/);
	assert.deepEqual(readdirSync(clone), []);
});

test('changedManifest names the first package manifest or lockfile of a patch', () => {
	const patch = (...paths: string[]) => paths.map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`).join('');
	assert.equal(changedManifest(patch('src/a.ts', 'apps/web/package.json')), 'apps/web/package.json');
	assert.equal(changedManifest(patch('pnpm-lock.yaml')), 'pnpm-lock.yaml');
	assert.equal(changedManifest(patch('src/package.json.ts', 'my-package.json')), undefined);
	assert.equal(changedManifest(''), undefined);
	// A line of a file is not a header.
	assert.equal(changedManifest('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+diff --git a/package.json b/package.json\n'), undefined);
});

test('a failed check in a container says when the diff changes the dependencies', async () => {
	const clone = mkdtempSync(join(root, 'clone-'));
	const task = { repo, base: 'HEAD', prompt: 'x', timeoutSec: 60, acceptance: { command: 'exit 1', timeoutSec: 5 }, container: { image: 'app:1', memory: '4g', cpus: 2, env: {} } };
	writeFileSync(join(clone, 'diff.patch'), 'diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n');
	const where = { imageId: 'sha256:fake', name: 'x', docker: DOCKER };
	assert.match((await runCheck(realExec, task, join(root, 'specs'), clone, clone, where)).note!, /package\.json, and the check has no network/);
	assert.equal((await runCheck(realExec, { ...task, acceptance: { command: 'true', timeoutSec: 5 } }, join(root, 'specs'), clone, clone, where)).note, undefined);
});

test('a diff with binary and Latin-1 files is checked: a pass passes, and a failure is no infra', async () => {
	writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 1, 255]));
	await git('add', '-A');
	await git('commit', '-q', '-m', 'logo');
	const env = { FAKE_CLAUDE_BINARY: '1' };
	const bytes = 'node -e "const { readFileSync } = require(\'fs\'); console.log([\'added.bin\', \'logo.bin\', \'latin1.txt\'].map((file) => readFileSync(file).toString(\'hex\')).join())"';
	const passed = await runSpec('binary', { acceptance: { command: bytes } }, { env });
	assert.equal(passed.run.acceptance.passed, true, passed.run.acceptance.note);
	assert.equal(readFileSync(join(passed.dir!, 'runs', 'baseline-1', 'acceptance.log'), 'utf8').trim(), '000102ff,000909fe,e90a');
	const failed = await runSpec('binary-failed', { acceptance: { command: 'exit 1' } }, { env });
	assert.deepEqual([failed.run.acceptance.passed, failed.run.acceptance.infra, failed.run.acceptance.exitCode], [false, undefined, 1]);
	// diff.patch keeps its form: it names a binary file and holds no content of it.
	assert.match(readFileSync(join(passed.dir!, 'runs', 'baseline-1', 'diff.patch'), 'utf8'), /Binary files .*added\.bin differ/);
	assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('eval-check-')), []);
});

test('a note holds no control character, and is short', async () => {
	const { run } = await runSpec('control', {}, { container: { image: 'app:1', setup: { command: `printf '\\033[31mred\\r\\nend' >&2; exit 3` } } });
	assert.match(run.acceptance.note, /setup failed.*red end/);
	assert.doesNotMatch(run.acceptance.note, /[\u0000-\u001f\u007f-\u009f]/);
	assert.ok(run.acceptance.note.length <= 300);
	assert.equal(changedManifest('diff --git a/x b/x\r/package.json\n'), undefined);
});

test('a failed check saves the names of its failing tests, from the whole output', async () => {
	// The name comes first: the saved log keeps the last 64 KB only.
	const command = `echo ' FAIL  a.test.ts > first'; node -e "process.stdout.write('x'.repeat(100000))"; echo; echo '      Tests  1 failed | 2 passed (3)'; exit 1`;
	const { run } = await runSpec('failed-names', { acceptance: { command } }, { container: null });
	assert.deepEqual(run.acceptance.failed, ['a.test.ts > first']);
	const passing = await runSpec('failed-none', { acceptance: { command: "echo ' FAIL  a.test.ts > retried'" } }, { container: null });
	assert.ok(!('failed' in passing.run.acceptance));
	const infra = await runSpec('failed-infra', { acceptance: { command: "echo ' FAIL  a.test.ts > first'; exit 3", infraExitCode: 3 } }, { container: null });
	assert.ok(!('failed' in infra.run.acceptance));
	const other = await runSpec('failed-pattern', { acceptance: { command: "echo 'KO: one'; exit 1", failedPattern: '^KO: (.+)$' } }, { container: null });
	assert.deepEqual(other.run.acceptance.failed, ['one']);
});
