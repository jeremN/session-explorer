import assert from 'node:assert/strict';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { withToken } from './api.ts';
import { findingKey } from '../core/labels.ts';
import { createApp } from './build.ts';
import { LaunchError, createLauncher, listSuites } from './launcher.ts';
import type { Launcher } from './launcher.ts';
import type { Rechecker } from './rechecker.ts';

const TOKEN = 'a'.repeat(64);
let root: string;
let server: Server;
let port: number;
let serverPort: number;
let calls: unknown[][] = [];
let failure: Error | undefined;
const record = (name: string, result: unknown) => (...args: unknown[]) => {
	calls.push([name, ...args]);
	if (failure) throw failure;
	return result as never;
};
const launcher: Launcher = {
	keyOf: () => 'key',
	plan: async (body) => record('plan', { maxUsd: 7, gradersUsd: null, runs: 8 })(body),
	start: async (body) => record('start', { id: 'the-id' })(body),
	current: record('current', { running: false, log: [], done: 0, planned: 0, spent: 0, resumable: false }),
	stop: record('stop', undefined),
	close: record('close', undefined)
};
before(async () => {
	root = mkdtempSync(join(tmpdir(), 'api-'));
	for (const dir of ['viewer', 'out', 'evals']) mkdirSync(join(root, dir));
	writeFileSync(join(root, 'viewer', 'index.html'), '<html><head><title>x</title></head></html>');
	writeFileSync(join(root, 'viewer', 'a.mjs'), 'export {};');
	writeFileSync(join(root, 'evals', 'a.json'), '{}');
	writeFileSync(join(root, 'evals', 'a.html'), '<script>1</script>');
	writeFileSync(join(root, 'evals', 'a.mjs'), '1');
	for (const name of ['acceptance.log', 'other.log', 'transcript.jsonl']) writeFileSync(join(root, 'evals', name), '<script>1</script>');
	writeFileSync(join(root, 'out', 'acceptance.log'), 'x');
	server = createApp({ viewerDir: join(root, 'viewer'), outDir: join(root, 'out'), evalDir: join(root, 'evals'), launcher, suites: () => record('suites', [{ name: 's' }])(), token: TOKEN, search: (asked) => record('search', { hits: [{ session: 's1', agent: 'claude', project: '-p', kind: 'prompt', snippet: '<b>flaky</b>' }], scanned: 1 })(asked) });
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	port = serverPort = (server.address() as AddressInfo).port;
});
after(async () => {
	await new Promise((done) => server.close(done));
	rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
	calls = [];
	failure = undefined;
});

type Answer = { status: number; headers: Record<string, unknown>; text: string };
// node:http, because fetch does not set Host. A header of undefined is left out.
const send = (method: string, path: string, headers: Record<string, string | undefined> = {}, body?: string, port = serverPort) =>
	new Promise<Answer>((done, failed) => {
		const all: Record<string, string | undefined> = { host: `127.0.0.1:${port}`, 'x-launch-token': TOKEN, ...(method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' } : {}), ...headers };
		const set = Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined));
		const call = request({ host: '127.0.0.1', port, method, path, headers: set, agent: false }, (response) => {
			let text = '';
			response.setEncoding('utf8').on('data', (part) => (text += part));
			response.on('end', () => done({ status: response.statusCode!, headers: response.headers, text }));
		});
		call.on('error', failed);
		call.end(body);
	});

const ROUTES = [['GET', '/api/search?q=flaky'], ['GET', '/api/suites'], ['GET', '/api/campaigns/current'], ['POST', '/api/campaigns/plan'], ['POST', '/api/campaigns'], ['POST', '/api/campaigns/current/stop'], ['POST', '/api/labels'], ['POST', '/api/recheck'], ['GET', '/api/recheck/current']];

test('a request without the right Host, Origin, type or token is 403, and calls nothing', async () => {
	const everywhere = [{ 'x-launch-token': undefined }, { 'x-launch-token': '' }, { 'x-launch-token': 'b'.repeat(64) }, { 'x-launch-token': `${TOKEN}a` }, { 'x-launch-token': 'é'.repeat(32) }, { host: 'evil.example' }, { host: `evil.example:${port}` }];
	const onPost = [{ origin: undefined }, { origin: 'null' }, { origin: 'https://evil.example' }, { origin: `https://127.0.0.1:${port}` }, { origin: `http://127.0.0.1:${port + 1}` }, { origin: `http://127.0.0.1:${port}.evil.example` }, { 'content-type': undefined }, { 'content-type': 'text/plain' }, { 'content-type': 'application/json-x' }];
	for (const [method, path] of ROUTES) {
		for (const headers of [...everywhere, ...(method === 'POST' ? onPost : [])]) {
			const answer = await send(method, path, headers, method === 'POST' ? '{"now":true}' : undefined);
			assert.equal(answer.status, 403, `${path} ${JSON.stringify(headers)}`);
		}
	}
	assert.deepEqual(calls, []);
});

test('a good request of each route', async () => {
	assert.deepEqual(JSON.parse((await send('GET', '/api/suites')).text), [{ name: 's' }]);
	assert.equal(JSON.parse((await send('GET', '/api/campaigns/current')).text).running, false);
	const body = '{"suite":"s"}';
	assert.deepEqual(JSON.parse((await send('POST', '/api/campaigns/plan', {}, body)).text), { maxUsd: 7, gradersUsd: null, runs: 8 });
	const local = await send('POST', '/api/campaigns', { host: `localhost:${port}`, origin: `http://localhost:${port}`, 'content-type': 'application/json; charset=utf-8' }, body);
	assert.deepEqual([local.status, JSON.parse(local.text)], [200, { id: 'the-id' }]);
	assert.equal(local.headers['cache-control'], 'no-store');
	const stop = await send('POST', '/api/campaigns/current/stop', {}, '{"now":false}');
	assert.deepEqual([stop.status, JSON.parse(stop.text)], [200, {}]);
	assert.deepEqual(calls, [['suites'], ['current'], ['plan', { suite: 's' }], ['start', { suite: 's' }], ['stop', false]]);
});

test('a body that is not JSON is 400, over 64 KB it is 413, and a stop needs a boolean', async () => {
	assert.equal((await send('POST', '/api/campaigns', {}, '{')).status, 400);
	assert.equal((await send('POST', '/api/campaigns', {}, '')).status, 400);
	assert.equal((await send('POST', '/api/campaigns', {}, JSON.stringify('x'.repeat(65 * 1024)))).status, 413);
	assert.equal((await send('POST', '/api/campaigns/current/stop', {}, '{}')).status, 400);
	assert.equal((await send('POST', '/api/campaigns/current/stop', {}, 'null')).status, 400);
	assert.deepEqual(calls, []);
});

test('the status of a launch error passes, and another error is 500 with no stack', async () => {
	failure = new LaunchError(409, 'une campagne tourne');
	const busy = await send('POST', '/api/campaigns', {}, '{}');
	assert.deepEqual([busy.status, JSON.parse(busy.text)], [409, { error: 'une campagne tourne' }]);
	failure = new Error('boom');
	for (const [method, path] of [['POST', '/api/campaigns'], ['GET', '/api/suites'], ['GET', '/api/campaigns/current']]) {
		const broken = await send(method, path, {}, method === 'POST' ? '{}' : undefined);
		assert.deepEqual([broken.status, JSON.parse(broken.text)], [500, { error: 'boom' }]);
	}
});

test('an unknown route is 404, and a wrong method is 405', async () => {
	assert.equal((await send('GET', '/api/nope')).status, 404);
	assert.equal((await send('GET', '/api/campaigns/plan')).status, 405);
	assert.equal((await send('POST', '/api/suites', {}, '{}')).status, 405);
	assert.equal((await send('DELETE', '/api/campaigns', { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' })).status, 405);
	assert.deepEqual(calls, []);
});

test('the page holds the token, cannot be framed and is not cached; the other files are as before', async () => {
	for (const path of ['/', '/index.html', '/?x=1']) {
		const page = await send('GET', path, { 'x-launch-token': undefined });
		assert.equal(page.status, 200);
		assert.ok(page.text.includes(`<meta name="launch-token" content="${TOKEN}">`), path);
		assert.deepEqual([page.headers['cache-control'], page.headers['x-frame-options'], page.headers['content-type']], ['no-store', 'DENY', 'text/html; charset=utf-8']);
	}
	const script = await send('GET', '/a.mjs', { 'x-launch-token': undefined });
	assert.deepEqual([script.status, script.text], [200, 'export {};']);
	assert.equal((await send('GET', '/evals/a.json')).status, 200);
	assert.equal((await send('GET', '/', { host: 'evil.example' })).status, 403);
});

test('a page or a script of the eval results is not served: it could read the token', async () => {
	assert.equal((await send('GET', '/evals/a.html')).status, 404);
	assert.equal((await send('GET', '/evals/a.mjs')).status, 404);
});

test('the log of a check is served as text, and no other log', async () => {
	const log = await send('GET', '/evals/acceptance.log');
	assert.deepEqual([log.status, log.text, log.headers['content-type'], log.headers['x-content-type-options']], [200, '<script>1</script>', 'text/plain; charset=utf-8', 'nosniff']);
	for (const path of ['/evals/other.log', '/evals/transcript.jsonl', '/data/acceptance.log']) assert.equal((await send('GET', path)).status, 404, path);
});

test('withToken adds the meta before the end of the head', () => {
	assert.equal(withToken('<head><title>x</title></head>', 'abc'), '<head><title>x</title><meta name="launch-token" content="abc"></head>');
});

test('end to end: the real campaign.ts with a fake agent, from the plan to the result', async () => {
	const dir = mkdtempSync(join(root, 'e2e-'));
	for (const name of ['repo', 'suite', 'out', 'tmp', 'projects']) mkdirSync(join(dir, name));
	const git = (...args: string[]) => execFileSync('git', ['-C', join(dir, 'repo'), ...args], { stdio: 'ignore' });
	git('init', '-q', '-b', 'main');
	git('config', 'user.email', 'test@localhost');
	git('config', 'user.name', 'test');
	writeFileSync(join(dir, 'repo', 'a.txt'), 'one\n');
	git('add', '-A');
	git('commit', '-q', '-m', 'init');
	writeFileSync(join(dir, 'suite', 'one.json'), JSON.stringify({
		name: 'one', task: { repo: join(dir, 'repo'), prompt: 'Make the change.', timeoutSec: 60, acceptance: { command: 'grep -q "agent was here" agent-output.txt' } },
		budget: { perRunUsd: 1, perEvalUsd: 6 }, runs: 3, configs: [{ name: 'base', model: 'sonnet' }, { name: 'tested', model: 'sonnet' }]
	}));
	const fake = join(import.meta.dirname, '..', 'eval-runner', 'fixtures', 'fake-claude.mjs');
	const suites = () => listSuites({ suites: [join(dir, 'suite')] }, join(dir, 'out'));
	const real = createLauncher({
		suites, outDir: join(dir, 'out'),
		spawn: (command, args, options) => nodeSpawn(command, [...args, '--claude', fake], { ...options, env: { ...process.env, TMPDIR: join(dir, 'tmp'), EVAL_RUNNER_PROJECTS_DIR: join(dir, 'projects') } })
	});
	const app = createApp({ viewerDir: join(root, 'viewer'), outDir: join(root, 'out'), evalDir: join(dir, 'out'), launcher: real, suites, token: TOKEN });
	await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
	const at = (app.address() as AddressInfo).port;
	const call = async (method: string, path: string, body?: unknown) => {
		const answer = await send(method, path, {}, body === undefined ? undefined : JSON.stringify(body), at);
		assert.equal(answer.status, 200, answer.text);
		return JSON.parse(answer.text);
	};
	try {
		const request = { suite: 'suite', tasks: ['one'], configs: ['base', 'tested'], reference: 'base', runs: 1, graders: [] };
		const { key, ...plan } = await call('POST', '/api/campaigns/plan', request);
		assert.deepEqual(plan, { runs: 2, maxUsd: 2, gradersUsd: 0 });
		const { id } = await call('POST', '/api/campaigns', { ...request, key });
		let state: Awaited<ReturnType<typeof call>>;
		for (let turn = 0; turn < 300; turn++) {
			state = await call('GET', '/api/campaigns/current');
			if (!state.running) break;
			await new Promise((wake) => setTimeout(wake, 100));
		}
		assert.deepEqual([state.running, state.id, state.exitCode, state.done, state.planned, state.status], [false, id, 0, 2, 2, 'done'], state.log.join('\n'));
		const saved = JSON.parse(readFileSync(join(dir, 'out', 'campaigns', id, 'campaign.json'), 'utf8'));
		assert.deepEqual(saved.results.map((result: { status: string }) => result.status), ['ok', 'ok']);
	} finally {
		await new Promise((done) => app.close(done));
	}
});

test('search: the query and the caps go to the search, a bad query is 400, and nothing is called', async () => {
	const answer = await send('GET', '/api/search?q=%20flaky%20&limit=5&days=7');
	assert.equal(answer.status, 200);
	assert.equal(answer.headers['cache-control'], 'no-store');
	// The snippet is data: the viewer escapes it.
	assert.equal(JSON.parse(answer.text).hits[0].snippet, '<b>flaky</b>');
	for (const path of ['/api/search', '/api/search?q=ab', '/api/search?q=flaky&limit=0', '/api/search?q=flaky&days=400']) assert.equal((await send('GET', path)).status, 400, path);
	assert.equal((await send('POST', '/api/search?q=flaky', {}, '{}')).status, 405);
	assert.deepEqual(calls, [['search', { query: 'flaky', limit: 5, days: 7 }]]);
});

test('search: a server without the search answers 404', async () => {
	const bare = createApp({ viewerDir: join(root, 'viewer'), outDir: join(root, 'out'), evalDir: join(root, 'evals'), launcher, suites: () => [], token: TOKEN });
	await new Promise<void>((done) => bare.listen(0, '127.0.0.1', done));
	const barePort = (bare.address() as AddressInfo).port;
	try {
		assert.equal((await send('GET', '/api/search?q=flaky', {}, undefined, barePort)).status, 404);
	} finally {
		await new Promise((done) => bare.close(done));
	}
});

// An invented eval with one graded run, in a nested folder as a campaign eval is.
const labelled = () => {
	const dir = join(root, 'evals', 'campaigns', 'c1', 'demo');
	mkdirSync(dir, { recursive: true });
	const findings = [{ severity: 'important', summary: 'a null is not checked', file: 'src/a.js', line: 4 }];
	writeFileSync(join(dir, 'eval.json'), JSON.stringify({ id: 'demo', runs: [{ id: 'r1', grades: { review: { status: 'ok', id: 'g1', flagged: true, findings } } }] }));
	rmSync(join(dir, 'labels.json'), { force: true });
	return { dir, key: findingKey(findings[0]) };
};
const label = (fields: Record<string, unknown>) => JSON.stringify({ eval: 'campaigns/c1/demo', run: 'r1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect', ...fields });

test('labels: a good label is saved in labels.json of the eval, and the answer holds the labels', async () => {
	const { dir, key } = labelled();
	const answer = await send('POST', '/api/labels', {}, label({}));
	assert.equal(answer.status, 200, answer.text);
	assert.deepEqual(JSON.parse(answer.text).labels.map((item: { verdict: string }) => item.verdict), ['defect']);
	assert.equal((await send('POST', '/api/labels', {}, label({ level: 'finding', finding: 0, key, verdict: 'false', note: 'checked at line 2' }))).status, 200);
	const saved = JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf8'));
	assert.deepEqual(saved.labels.map((item: { level: string; verdict: string }) => [item.level, item.verdict]), [['run', 'defect'], ['finding', 'false']]);
	// The page reads the labels as it reads eval.json.
	assert.equal((await send('GET', '/evals/campaigns/c1/demo/labels.json')).status, 200);
});

test('labels: a folder out of the evals, a folder with no eval.json, or a wrong label is refused, and no file is written', async () => {
	const { dir } = labelled();
	const outside = join(root, 'out', 'stolen');
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, 'eval.json'), JSON.stringify({ id: 'x', runs: [{ id: 'r1', grades: { review: { status: 'ok', id: 'g1', flagged: true, findings: [] } } }] }));
	for (const place of ['../out/stolen', 'campaigns/../../out/stolen', outside, '/etc', 'campaigns\\c1\\demo', 'campaigns/c1/demo\u0000', '', '.', 'campaigns/c1', 'nope', 42, null]) {
		const answer = await send('POST', '/api/labels', {}, label({ eval: place }));
		assert.ok([400, 404].includes(answer.status), `${JSON.stringify(place)}: ${answer.status}`);
	}
	assert.equal((await send('POST', '/api/labels', {}, label({ verdict: 'real' }))).status, 400);
	assert.equal((await send('POST', '/api/labels', {}, label({ note: 'x'.repeat(201) }))).status, 400);
	assert.equal((await send('POST', '/api/labels', {}, label({ gradeId: 'old' }))).status, 409);
	assert.equal((await send('POST', '/api/labels', {}, label({ run: 'zz' }))).status, 409);
	assert.throws(() => readFileSync(join(dir, 'labels.json')));
	assert.throws(() => readFileSync(join(outside, 'labels.json')));
});

test('labels: a symlink in the evals that points out of them is refused', async () => {
	const outside = mkdtempSync(join(tmpdir(), 'api-outside-'));
	writeFileSync(join(outside, 'eval.json'), JSON.stringify({ id: 'x', runs: [{ id: 'r1', grades: { review: { status: 'ok', id: 'g1', flagged: true, findings: [] } } }] }));
	execFileSync('ln', ['-s', outside, join(root, 'evals', 'link')]);
	const answer = await send('POST', '/api/labels', {}, label({ eval: 'link' }));
	assert.equal(answer.status, 404, answer.text);
	assert.throws(() => readFileSync(join(outside, 'labels.json')));
	rmSync(outside, { recursive: true, force: true });
});

test('recheck: the route checks the eval folder, passes it to the rechecker, and a campaign waits for the recheck', async () => {
	const dir = join(root, 'evals', 'campaigns', 'c2', 'spec');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'eval.json'), JSON.stringify({ runs: [] }));
	const seen: unknown[] = [];
	let running = false;
	const rechecker: Rechecker = {
		start: async (folder, id) => {
			seen.push([folder.endsWith(join('campaigns', 'c2', 'spec')), id]);
			running = true;
			return { runs: ['r1'] };
		},
		current: () => ({ running, runs: [], log: [] }),
		close: () => {}
	};
	const app = createApp({ viewerDir: join(root, 'viewer'), outDir: join(root, 'out'), evalDir: join(root, 'evals'), launcher, suites: () => [], token: TOKEN, rechecker });
	await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
	const appPort = (app.address() as AddressInfo).port;
	try {
		for (const id of ['../x', '/abs', 'campaigns/c2/none', 1]) assert.equal((await send('POST', '/api/recheck', {}, JSON.stringify({ eval: id }), appPort)).status, (id === 'campaigns/c2/none' ? 404 : 400), String(id));
		const good = await send('POST', '/api/recheck', {}, JSON.stringify({ eval: 'campaigns/c2/spec' }), appPort);
		assert.deepEqual([good.status, JSON.parse(good.text)], [200, { runs: ['r1'] }]);
		assert.deepEqual(seen, [[true, 'campaigns/c2/spec']]);
		assert.equal(JSON.parse((await send('GET', '/api/recheck/current', {}, undefined, appPort)).text).running, true);
		assert.equal((await send('POST', '/api/campaigns', {}, '{"suite":"s"}', appPort)).status, 409);
		assert.ok(!calls.some((call) => call[0] === 'start'));
	} finally {
		await new Promise((done) => app.close(done));
	}
	// Without a rechecker, both routes are 404.
	assert.equal((await send('POST', '/api/recheck', {}, JSON.stringify({ eval: 'campaigns/c2/spec' }))).status, 404);
	assert.equal((await send('GET', '/api/recheck/current')).status, 404);
});
