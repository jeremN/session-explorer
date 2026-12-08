#!/usr/bin/env node
// A fake `docker` for the tests. `run` starts the fake agent of the same name (or `sh -c` for a grader in the agent image) in the folder mounted at /work, with only
// the variables named by `-e`, and HOME set to the folder mounted at /home/agent. `image inspect` succeeds unless
// FAKE_DOCKER_NO_IMAGE is set. With FAKE_DOCKER_DOWN, the daemon does not answer: `image` and `version` fail. FAKE_DOCKER_LOG names a file where every call appends its argv as one JSON line.
// The network calls succeed: `network`, a detached `run -d` (the proxy), `inspect` (the proxy runs), and `logs` (the
// proxy listens, and refuses FAKE_DOCKER_DENY when it is set).
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify({ args, passed: args[0] === 'run' ? Object.fromEntries(args.flatMap((value, index) => (args[index - 1] === '-e' ? [[value, process.env[value]]] : []))) : undefined })}\n`);
if (process.env.FAKE_DOCKER_DOWN && (args[0] === 'image' || args[0] === 'version')) {
	console.error('failed to connect to the docker API at unix:///fake.sock');
	process.exit(1);
}
if (args[0] === 'context') {
	console.log('fake-context');
	process.exit(0);
}
if (args[0] === 'version') {
	console.log('29.0.0');
	process.exit(0);
}
if (args[0] === 'image') {
	if (process.env.FAKE_DOCKER_NO_IMAGE) process.exit(1);
	console.log(process.env.FAKE_DOCKER_IMAGE_ID ?? 'sha256:fake');
	process.exit(0);
}
if (args[0] === 'rm' || args[0] === 'network') process.exit(0);
// A service (task.services): `port` prints the published address, `exec` runs its ready command. FAKE_DOCKER_SERVICE_DOWN: never ready.
if (args[0] === 'port') {
	console.log('127.0.0.1:55012');
	process.exit(0);
}
if (args[0] === 'exec') process.exit(process.env.FAKE_DOCKER_SERVICE_DOWN ? 1 : 0);
if (args[0] === 'inspect') {
	// A check container that the test refuses never started.
	if (args[2] === '{{.State.StartedAt}}') {
		console.log(process.env.FAKE_DOCKER_CHECK_EXIT ? '0001-01-01T00:00:00Z' : '2026-11-30T10:00:00Z');
		process.exit(0);
	}
	console.log('true');
	process.exit(0);
}
if (args[0] === 'logs') {
	console.log(JSON.stringify({ listening: 3128, allow: [] }));
	if (process.env.FAKE_DOCKER_DENY) console.log(JSON.stringify({ verdict: 'deny', method: 'CONNECT', target: process.env.FAKE_DOCKER_DENY }));
	process.exit(0);
}
if (args[0] === 'run' && args[1] === '-d') process.exit(0);
if (args[0] !== 'run') process.exit(2);

// A check container: the command runs with sh in the folder mounted at /work, with only the variables of `-e`.
// FAKE_DOCKER_CHECK_EXIT: docker itself ends with this code.
if (args.includes('--entrypoint')) {
	if (process.env.FAKE_DOCKER_CHECK_EXIT) {
		console.error('docker: refused by the test');
		process.exit(Number(process.env.FAKE_DOCKER_CHECK_EXIT));
	}
	const work = args.find((value) => value.startsWith('type=bind') && value.endsWith('target=/work'));
	const passed = args.flatMap((value, position) => (args[position - 1] === '-e' ? [value] : [])).map((value) => (value.includes('=') ? value.split(/=(.*)/s).slice(0, 2) : [value, process.env[value]]));
	const run = spawn('sh', ['-c', args.at(-1)], { cwd: /source=([^,]+)/.exec(work)[1], env: { PATH: process.env.PATH, ...Object.fromEntries(passed) }, stdio: 'inherit' });
	process.exit(await new Promise((resolve) => run.on('exit', (code) => resolve(code ?? 1))));
}

const WITH_VALUE = new Set(['--name', '--user', '--cap-drop', '--security-opt', '--pids-limit', '--memory', '--cpus', '--network', '--dns', '-v', '--mount', '-w', '-e']);
const mounts = {};
const names = [];
let index = 1;
for (; index < args.length && args[index].startsWith('-'); index++) {
	const flag = args[index];
	if (!WITH_VALUE.has(flag)) continue;
	const value = args[++index];
	if (flag === '-v') mounts[value.slice(value.lastIndexOf(':') + 1)] = value.slice(0, value.lastIndexOf(':'));
	if (flag === '--mount') mounts[/target=([^,]+)/.exec(value)[1]] = /source=([^,]+)/.exec(value)[1];
	if (flag === '-e') names.push(value);
}
const [, command, ...rest] = args.slice(index);
// A value that names a path in the container gets the host path of its mount, as the process would see it.
const host = (value) => Object.entries(mounts).reduce((path, [inside, outside]) => (path === inside || path?.startsWith(`${inside}/`) ? outside + path.slice(inside.length) : path), value);
const env = { PATH: process.env.PATH, HOME: mounts['/home/agent'], ...Object.fromEntries(names.map((name) => [name, host(process.env[name])])) };
// `sh -c <command>`: a grader in the agent image.
const child = command === 'sh' ? spawn('sh', rest, { cwd: mounts['/work'], env, stdio: 'inherit' }) : spawn(process.execPath, [join(import.meta.dirname, `fake-${command}.mjs`), ...rest], { cwd: mounts['/work'], env, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
