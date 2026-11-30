// The boundary of the check container, with a real Docker. Set EVAL_DOCKER_TEST_IMAGE to a local image with sh and node.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { checkImage, runUntrusted } from './check-container.ts';
import { realExec } from './exec.ts';

const image = process.env.EVAL_DOCKER_TEST_IMAGE;
const skip = image ? false : 'EVAL_DOCKER_TEST_IMAGE is not set';
let root: string;
let clone: string;
let specs: string;
let canary: string;
let imageId: string;

before(async () => {
	if (!image) return;
	root = mkdtempSync(join(tmpdir(), 'eval-docker-test-'));
	clone = mkdtempSync(join(root, 'clone-'));
	specs = mkdtempSync(join(root, 'specs-'));
	writeFileSync(join(specs, 'check.sh'), 'echo from-the-spec\n');
	// A file of the home folder, next to the real ones.
	canary = join(mkdtempSync(join(homedir(), '.eval-docker-canary-')), 'secret');
	writeFileSync(canary, 'canary-secret');
	const found = await checkImage(realExec, image);
	assert.ok('id' in found, JSON.stringify(found));
	imageId = found.id;
});
after(() => {
	if (!image) return;
	rmSync(root, { recursive: true, force: true });
	rmSync(join(canary, '..'), { recursive: true, force: true });
});

let count = 0;
const call = (command: string, timeoutMs = 60_000, name = `eval-docker-test-${process.pid}-${++count}`) =>
	runUntrusted(realExec, { command, clone, env: { EVAL_SPEC_DIR: specs }, timeoutMs, container: { spec: { image: image!, memory: '512m', cpus: 1, env: { MODE: 'check' } }, imageId, name, mounts: [specs] } });

test('the container sees the clone and the spec folder, and writes only in the clone, /tmp and its home', { skip }, async () => {
	const ok = await call('sh "$EVAL_SPEC_DIR/check.sh" && echo made > made && echo x > /tmp/x && echo x > "$HOME/x" && echo "$MODE $HOME $(pwd)"');
	assert.equal(ok.code, 0, ok.stderr);
	assert.equal(ok.stdout, 'from-the-spec\ncheck /home/agent /work\n');
	assert.equal(readFileSync(join(clone, 'made'), 'utf8'), 'made\n');
	for (const path of ['/x', '/etc/x', '/usr/x', '"$EVAL_SPEC_DIR/x"']) assert.notEqual((await call(`echo x > ${path}`)).code, 0, path);
	assert.equal(existsSync(join(specs, 'x')), false);
});

test('the container reads no file of the home folder and no variable of the host', { skip }, async () => {
	process.env.EVAL_CANARY_HOST = 'canary-secret';
	try {
		const result = await call(`cat "${canary}"; ls "${homedir()}"; env; cat /proc/1/environ | tr '\\0' '\\n'`);
		assert.doesNotMatch(result.stdout + result.stderr, /canary-secret/);
		assert.match(result.stderr, /No such file/);
		const names = result.stdout.split('\n').map((line) => line.split('=')[0]);
		for (const name of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASS/.test(name)) assert.equal(names.includes(name), false, name);
	} finally {
		delete process.env.EVAL_CANARY_HOST;
	}
});

test('the container opens no socket to the host or to the internet', { skip }, async () => {
	const server = createServer((socket) => socket.end()).listen(0, '0.0.0.0');
	await new Promise((resolve) => server.once('listening', resolve));
	const { port } = server.address() as { port: number };
	try {
		const script = `const net = require('node:net'); const [host, port] = process.argv.slice(1); const socket = net.connect({ host, port: Number(port), timeout: 3000 }); socket.on('connect', () => { console.log('connected'); process.exit(0); }); socket.on('error', (error) => { console.log(error.code); process.exit(0); }); socket.on('timeout', () => { console.log('timeout'); process.exit(0); });`;
		for (const [host, to] of [['host.docker.internal', port], ['172.17.0.1', port], ['1.1.1.1', 443], ['example.com', 443]]) {
			const result = await call(`node -e "${script}" ${host} ${to}`);
			assert.equal(result.code, 0, result.stderr);
			assert.doesNotMatch(result.stdout, /connected/, String(host));
			assert.match(result.stdout, /^(E[A-Z_]+|timeout)/);
		}
	} finally {
		server.close();
	}
});

test('a timeout leaves no container, and Docker tells a refusal from an exit code', { skip }, async () => {
	const name = `eval-docker-test-${process.pid}-slow`;
	const slow = await call('sleep 60', 2_000, name);
	assert.equal(slow.timedOut, true);
	const left = spawnSync('docker', ['ps', '-a', '--filter', `name=${name}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
	assert.equal(left.stdout, '');
	// The command ends with the code of Docker: still a result of the command.
	const own = await call('exit 125');
	assert.deepEqual([own.code, own.infra], [125, undefined]);
	assert.equal((await call('no-such-command')).code, 127);
	const refused = await runUntrusted(realExec, { command: 'true', clone, env: {}, timeoutMs: 30_000, container: { spec: { image: image!, memory: '1m', cpus: 1, env: {} }, imageId, name: `eval-docker-test-${process.pid}-refused`, mounts: [] } });
	assert.match(refused.infra ?? '', /docker run failed/);
});

test('a command that takes too much memory gets the note', { skip }, async () => {
	const result = await call(`node -e "const all = []; for (;;) all.push(Buffer.alloc(16e6, 1))"`);
	assert.equal(result.code, 137, `${result.code} ${result.stderr}`);
	assert.match(result.note!, /out of memory \(limit 512m\)/);
});
