import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { checkArgs, checkImage, hardLink, liveContainers, runUntrusted } from './check-container.ts';
import { realExec } from './exec.ts';
import type { Exec, ExecOptions, ExecResult } from './exec.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-check-container-'));
after(() => rmSync(root, { recursive: true, force: true }));

const container = { image: 'app:1', memory: '4g', cpus: 2, env: { CI: 'true' } };
const options = { container, imageId: 'sha256:abc', name: 'run-1-check', clone: '/tmp/clone', user: '501:20', command: 'npm test', mounts: ['/specs'], env: { EVAL_SPEC_DIR: '/specs' } };

// Records each call and answers `run` with the given result.
function fake(result: Partial<ExecResult> | (() => never) = {}) {
	const calls: { command: string; args: string[]; options?: ExecOptions }[] = [];
	const exec: Exec = async (command, args, given) => {
		calls.push({ command, args, options: given });
		if (args[0] === 'run' && typeof result === 'function') result();
		return { code: 0, stdout: '', stderr: '', timedOut: false, ...(args[0] === 'run' ? (result as Partial<ExecResult>) : {}) };
	};
	return { calls, exec };
}
const run = (exec: Exec, extra: object = {}) => runUntrusted(exec, { command: 'npm test', clone: '/tmp/clone', env: { EVAL_SPEC_DIR: '/specs' }, timeoutMs: 1000, container: { spec: container, imageId: 'sha256:abc', name: 'run-1-check', mounts: ['/specs'], docker: 'docker', ...extra } });

test('checkArgs: no network, no capability, a read-only root, the clone and read-only folders, and no value in the argv', () => {
	const { args, env } = checkArgs(options);
	assert.deepEqual(args, [
		...['run', '--init', '--pull', 'never', '--name', 'run-1-check', '--network', 'none', '--user', '501:20'],
		...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--read-only'],
		...['--memory', '4g', '--memory-swap', '4g', '--cpus', '2'],
		...['--tmpfs', '/tmp:mode=1777,exec', '--tmpfs', '/home/agent:mode=1777,exec'],
		...['--mount', 'type=bind,source=/tmp/clone,target=/work', '--mount', 'type=bind,source=/specs,target=/specs,readonly', '-w', '/work'],
		...['-e', 'HOME=/home/agent', '-e', 'CI', '-e', 'EVAL_SPEC_DIR'],
		...['--entrypoint', 'sh', 'sha256:abc', '-c', 'npm test']
	]);
	assert.deepEqual(env, { CI: 'true', EVAL_SPEC_DIR: '/specs' });
});

test('checkArgs refuses a path that would change its mount, and a mount over the folders of the container', () => {
	assert.throws(() => checkArgs({ ...options, mounts: ['/specs,readonly=false'] }), /comma/);
	assert.throws(() => checkArgs({ ...options, clone: '/tmp/a,b' }), /comma/);
	assert.throws(() => checkArgs({ ...options, mounts: ['relative'] }), /absolute/);
	for (const path of ['/', '/work', '/work/x', '/home/agent']) assert.throws(() => checkArgs({ ...options, mounts: [path] }), /cannot be mounted/, path);
	// The same folder twice is one mount.
	assert.equal(checkArgs({ ...options, mounts: ['/specs', '/specs'] }).args.filter((arg) => arg.includes('source=/specs')).length, 1);
});

test('a container run: the client keeps the host environment, and the container goes after it', async () => {
	const { calls, exec } = fake({ stdout: 'ok' });
	const result = await run(exec);
	assert.equal(result.stdout, 'ok');
	assert.deepEqual(calls.map((call) => call.args[0]), ['run', 'rm']);
	assert.deepEqual(calls[1].args, ['rm', '--force', 'run-1-check']);
	assert.equal(calls[0].options?.cleanEnv, undefined);
	assert.equal(calls[0].options?.timeoutMs, 1000);
	assert.deepEqual(calls[0].options?.env, { CI: 'true', EVAL_SPEC_DIR: '/specs' });
	assert.deepEqual([...liveContainers()], []);
});

test('the name is live while the container runs, and a thrown error still removes the container', async () => {
	let during: string[] = [];
	const { calls, exec } = fake(() => {
		during = [...liveContainers()].map((entry) => entry.name);
		throw new Error('spawn failed');
	});
	await assert.rejects(run(exec), /spawn failed/);
	assert.deepEqual(during, ['run-1-check']);
	assert.equal(calls.at(-1)?.args[0], 'rm');
	assert.deepEqual([...liveContainers()], []);
});

test('an error of Docker is an infra failure, 137 gets a note, an exit code of the command and a timeout are left alone', async () => {
	const of = async (result: Partial<ExecResult>) => {
		const { infra, note, code } = await run(fake(result).exec);
		return { infra, note, code };
	};
	// The code of an agent can exit 125 itself: that is a failure, not infra.
	const started = fake({ code: 125 });
	const own: Exec = async (command, args, given) => (args[0] === 'inspect' ? { code: 0, stdout: '2026-11-30T10:00:00Z\n', stderr: '', timedOut: false } : started.exec(command, args, given));
	assert.equal((await run(own)).infra, undefined);
	// An image without sh: Docker ends with 126 or 127 and the container never starts.
	for (const code of [126, 127]) {
		const missing = fake({ code });
		const exec: Exec = async (command, args, given) => (args[0] === 'inspect' ? { code: 0, stdout: '0001-01-01T00:00:00Z\n', stderr: '', timedOut: false } : missing.exec(command, args, given));
		assert.match((await run(exec)).infra!, /docker run failed/);
	}
	const never: Exec = async (command, args, given) => (args[0] === 'inspect' ? { code: 0, stdout: '0001-01-01T00:00:00Z\n', stderr: '', timedOut: false } : started.exec(command, args, given));
	assert.match((await run(never)).infra!, /docker run failed/);
	const refused = await of({ code: 125, stderr: 'docker: no such image' });
	assert.match(refused.infra!, /no such image/);
	assert.match((await of({ code: 137 })).note!, /out of memory \(limit 4g\)/);
	assert.deepEqual(await of({ code: 137, timedOut: true }), { infra: undefined, note: undefined, code: 137 });
	// No docker on this machine: the process did not start.
	assert.match((await of({ code: null, stderr: 'spawn docker ENOENT' })).infra!, /ENOENT/);
	for (const code of [126, 127]) {
		const ran = fake({ code });
		const exec: Exec = async (command, args, given) => (args[0] === 'inspect' ? { code: 0, stdout: '2026-11-30T10:00:00Z\n', stderr: '', timedOut: false } : ran.exec(command, args, given));
		assert.equal((await run(exec)).infra, undefined);
	}
	for (const code of [0, 1]) assert.deepEqual(await of({ code }), { infra: undefined, note: undefined, code });
});

test('without a container the command runs on the host with the minimal environment', async () => {
	const { calls, exec } = fake();
	await runUntrusted(exec, { command: 'npm test', clone: '/c', env: { A: '1' }, timeoutMs: 5, passEnv: ['B'] });
	assert.deepEqual(calls, [{ command: 'sh', args: ['-c', 'npm test'], options: { cwd: '/c', env: { A: '1' }, cleanEnv: true, passEnv: ['B'], timeoutMs: 5 } }]);
});

test('checkImage gives the id, or says that the runner does not build the image, or that Docker does not answer', async () => {
	const answer = (inspect: Partial<ExecResult>, version: Partial<ExecResult> = { stdout: '29.0' }): Exec => async (_command, args) => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...(args[0] === 'image' ? inspect : args[0] === 'version' ? version : { stdout: 'ctx' }) });
	assert.deepEqual(await checkImage(answer({ stdout: 'sha256:abc\n' }), 'app:1'), { id: 'sha256:abc' });
	const missing = (await checkImage(answer({ code: 1 }), 'app:1')) as { problem: string };
	assert.match(missing.problem, /app:1 is missing.*does not build or pull/);
	assert.doesNotMatch(missing.problem, /eval:image/);
	const down = (await checkImage(answer({ code: 1 }, { code: 1, stderr: 'cannot connect' }), 'app:1')) as { problem: string };
	assert.match(down.problem, /Docker does not answer \(context ctx\): cannot connect/);
});

test('hardLink names a file that another folder can share, and nothing in a plain clone', async () => {
	const clone = mkdtempSync(join(root, 'clone-'));
	writeFileSync(join(clone, 'plain'), 'x');
	assert.equal(await hardLink(realExec, clone), undefined);
	writeFileSync(join(root, 'store'), 'x');
	linkSync(join(root, 'store'), join(clone, 'linked'));
	assert.equal(await hardLink(realExec, clone), join(clone, 'linked'));
	// A search that fails proves nothing.
	await assert.rejects(hardLink(realExec, join(root, 'no-such-clone')), /hard link/);
});

test('an aborted signal still removes the container', async () => {
	// A campaign gives its signal to each call of its graders, so the cleanup call does not start either.
	const log = join(root, 'rm.log');
	const docker = join(root, 'docker.sh');
	writeFileSync(docker, `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
	const controller = new AbortController();
	controller.abort();
	const exec: Exec = (command, args, given) => realExec(command, args, { ...given, signal: controller.signal });
	const result = await run(exec, { docker });
	assert.equal(result.aborted, true);
	assert.match(readFileSync(log, 'utf8'), /rm --force run-1-check/);
});

test('a signal to a runner removes its container and ends it', async () => {
	const log = join(root, 'signal.log');
	const docker = join(root, 'slow-docker.sh');
	writeFileSync(docker, `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" = run ] && exec sleep 30\nexit 0\n`, { mode: 0o755 });
	const script = join(root, 'runner.mts');
	const here = import.meta.dirname;
	writeFileSync(script, `import { runUntrusted, stopOnSignal } from '${here}/check-container.ts';
import { realExec } from '${here}/exec.ts';
stopOnSignal();
setTimeout(() => process.kill(process.pid, 'SIGINT'), 500);
await runUntrusted(realExec, { command: 'true', clone: '/c', env: {}, timeoutMs: 30000, container: { spec: { image: 'a', memory: '1g', cpus: 1, env: {} }, imageId: 'x', name: 'n', mounts: [], docker: '${docker}' } });
`);
	const result = await realExec(process.execPath, [script], { timeoutMs: 10_000 });
	assert.deepEqual([result.code, result.timedOut], [130, false], result.stderr);
	assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['run', 'rm']);
});
