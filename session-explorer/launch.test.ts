import assert from 'node:assert/strict';
import { test } from 'node:test';

import { blockReason, estimate, mountLaunch, normalize, renderConfirm, renderCurrent, renderLaunch, renderTask, sharedConfigs } from './viewer/launch.mjs';

const task = (name: string, configs: string[], extra: Record<string, unknown> = {}) => ({
	name, file: `/s/${name}.json`, summary: `About ${name}.`, prompt: 'Do it.', acceptance: 'pnpm test', hiddenTests: ['a.test.ts', 'b.test.ts'], perRunUsd: 2, gradersUsd: 3,
	configs: configs.map((config) => ({ name: config, description: `The ${config}.`, usd: 0.5, sec: 60 })),
	graders: [{ name: 'review', description: 'A review.', usd: 0.75 }], ...extra
});
const suite = (extra: Record<string, unknown> = {}) => ({ name: 'hard', dir: '/s', tasks: [task('one', ['bare', 'harness', 'hook']), task('two', ['harness', 'bare'])], errors: [], ...extra });
const html = (suites: unknown[], state: Record<string, unknown> = {}) => renderLaunch(suites, normalize(suites, state));
const tag = (text: string, id: string) => new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(text)?.[0] ?? assert.fail(`no element ${id}`);

test('sharedConfigs names the tasks that lack a config', () => {
	assert.deepEqual(sharedConfigs(suite().tasks), [
		{ name: 'bare', description: 'The bare.', missingIn: [] },
		{ name: 'harness', description: 'The harness.', missingIn: [] },
		{ name: 'hook', description: 'The hook.', missingIn: ['two'] }
	]);
	assert.deepEqual(sharedConfigs([]), []);
});

test('normalize picks the first suite, every task, the first two shared configs, the first as reference, every grader, 3 runs, one at a time, no retry', () => {
	assert.deepEqual(normalize([suite()], {}), { suite: 'hard', tasks: ['one', 'two'], configs: ['bare', 'harness'], reference: 'bare', graders: ['review'], runs: 3, concurrency: 1, retries: 0 });
	assert.deepEqual([normalize([suite()], { concurrency: 4, retries: 2 }).concurrency, normalize([suite()], { concurrency: 4, retries: 2 }).retries], [4, 2]);
	for (const concurrency of [0, 17, 1.5]) assert.equal(normalize([suite()], { concurrency }).concurrency, 1);
	for (const retries of [-1, 6, 0.5]) assert.equal(normalize([suite()], { retries }).retries, 0);
});

test('normalize drops what the selection no longer offers, and the reference follows the configs', () => {
	const state = normalize([suite()], { suite: 'hard', tasks: ['one', 'two', 'gone'], configs: ['hook', 'harness', 'bare'], reference: 'hook', graders: ['gone'], runs: 5 });
	assert.deepEqual([state.tasks, state.configs, state.reference, state.graders, state.runs], [['one', 'two'], ['bare', 'harness'], 'bare', [], 5]);
	assert.deepEqual(normalize([suite()], { tasks: ['one'], configs: ['hook', 'harness'], reference: 'hook' }).reference, 'hook');
	assert.deepEqual(normalize([suite()], { tasks: [] }).tasks, []);
	for (const runs of [0, 21, 1.5, Number.NaN]) assert.equal(normalize([suite()], { runs }).runs, 3);
});

test('a config that one task lacks is disabled and says why', () => {
	const text = html([suite()]);
	assert.match(tag(text, 'launch-config-hook'), / disabled/);
	assert.doesNotMatch(tag(text, 'launch-config-bare'), / disabled/);
	assert.match(tag(text, 'launch-config-bare'), / checked/);
	assert.match(text, /absente de two/);
	assert.match(text, /The harness\./);
});

test('fewer than two configs, or no task, disables the button with a reason', () => {
	assert.equal(blockReason(normalize([suite()], {})), undefined);
	const one = [suite({ tasks: [task('one', ['bare'])] })];
	assert.match(html(one), /Il faut deux configs ou plus/);
	assert.match(tag(html(one), 'launch-go'), / disabled/);
	assert.match(html([suite()], { tasks: [] }), /Choisissez une tâche ou plus/);
	assert.doesNotMatch(tag(html([suite()]), 'launch-go'), / disabled/);
});

test('the reference buttons are the selected configs', () => {
	const text = html([suite()]);
	assert.match(tag(text, 'launch-reference-bare'), / checked/);
	assert.doesNotMatch(tag(text, 'launch-reference-harness'), / checked/);
	assert.doesNotMatch(text, /launch-reference-hook/);
});

test('the errors of a suite show the file and the message, and its other tasks stay', () => {
	const text = html([suite({ errors: [{ file: 'bad.json', message: 'spec.task: <required>' }] })]);
	assert.match(text, /bad\.json/);
	assert.match(text, /spec\.task: &lt;required&gt;/);
	assert.match(text, /launch-task-one/);
});

test('no suite explains where to set one', () => {
	assert.match(html([]), /"suites"/);
});

test('a task shows its summary, prompt, hidden tests and check, escaped', () => {
	const text = renderTask(task('one', ['bare'], { prompt: 'A <b>bold</b> prompt', summary: '<b>s</b>', acceptance: 'a && <b>' }));
	assert.doesNotMatch(text, /<b>/);
	assert.match(text, /A &lt;b&gt;bold/);
	assert.match(text, /2 fichiers de tests cachés/);
	assert.match(text, /a\.test\.ts/);
	assert.match(renderTask(task('one', ['bare'], { hiddenTests: [] })), /vérifié par une commande/);
});

test('the estimate shows the runs, the likely spend and time', () => {
	// 2 tasks, 2 configs, 3 runs: 12 runs at 0.5 $, and a review of 0.75 $ each, at most 3 $ per task.
	const text = html([suite()]);
	assert.match(text, /12 runs/);
	assert.match(text, /≈ 12,00 \$/);
	assert.match(text, /≈ 12 min/);
	assert.equal(estimate(suite().tasks, ['bare', 'harness'], 3, ['review']).usd, 12);
	const fresh = [suite({ tasks: [task('one', ['a', 'b'], { configs: [{ name: 'a' }, { name: 'b' }] })] })];
	assert.match(html(fresh), /durée inconnue/);
});

test('the confirmation shows the maximum with the graders, and says when the graders have no cap', () => {
	const state = normalize([suite()], {});
	assert.match(renderConfirm({ runs: 12, maxUsd: 24, gradersUsd: 6 }, state), /30,00 \$/);
	const open = renderConfirm({ runs: 12, maxUsd: 24, gradersUsd: null }, state);
	assert.match(open, /24,00 \$/);
	assert.match(open, /plafond des correcteurs non défini/);
	assert.doesNotMatch(tag(open, 'launch-start'), / disabled/);
	assert.match(tag(renderConfirm({ runs: 12, maxUsd: 24, gradersUsd: 0 }, { ...state, starting: true }), 'launch-start'), / disabled/);
});

const current = (extra: Record<string, unknown> = {}) => ({ running: true, id: '20261130-101112-launcher-hard', startedAt: '2026-11-30T10:11:12Z', log: [], done: 3, planned: 12, spent: 1.5, resumable: false, ...extra });

test('a running campaign shows its progress and the two stops, and the second asks first', () => {
	const text = renderCurrent(current({ log: ['<b>line</b>'] }));
	assert.match(text, /3 \/ 12/);
	assert.match(text, /1,50 \$/);
	assert.match(text, /&lt;b&gt;line/);
	assert.match(text, /id="run-stop"/);
	assert.match(text, /id="run-stop-now"/);
	assert.doesNotMatch(text, /id="run-resume"|dépense est perdue/);
	const killing = renderCurrent(current({ stopping: 'now' }));
	assert.doesNotMatch(killing, /<button/);
	const stopping = renderCurrent(current({ stopping: 'run' }));
	assert.match(stopping, /Arrêt demandé/);
	assert.doesNotMatch(stopping, /id="run-stop"/);
	assert.match(stopping, /id="run-stop-now"/);
	const armed = renderCurrent(current(), { armed: true });
	assert.match(armed, /dépense est perdue/);
	assert.match(armed, /id="run-stop-confirm"/);
});

test('a start that failed shows the exit code and the output, with no endless progress', () => {
	const text = renderCurrent(current({ running: false, exitCode: 2, done: 0, planned: 0, log: ['the image app:1 is missing'] }));
	assert.match(text, /code 2/);
	assert.match(text, /the image app:1 is missing/);
	assert.doesNotMatch(text, /id="run-stop"|En cours<|#evals\/campaigns/);
});

test('a campaign that can resume offers it, and one with results links to them', () => {
	const text = renderCurrent(current({ running: false, exitCode: 130, resumable: true }));
	assert.match(text, /id="run-resume"/);
	assert.match(text, /href="#evals\/campaigns\/20261130-101112-launcher-hard"/);
	assert.doesNotMatch(renderCurrent(current({ running: false, exitCode: 0, done: 12 })), /id="run-resume"/);
	assert.match(renderCurrent({ running: false, log: [], done: 0, planned: 0, spent: 0, resumable: false }), /Aucune campagne/);
});

test('a finished campaign with a run in error is finished, and a refused resume shows its code', () => {
	const done = renderCurrent(current({ running: false, exitCode: 1, done: 12, status: 'done' }));
	assert.match(done, /terminée, avec des erreurs/);
	assert.doesNotMatch(done, /arrêt, code/);
	const refused = renderCurrent(current({ running: false, exitCode: 2, resumable: true, status: 'interrupted' }));
	assert.match(refused, /arrêt, code 2/);
	assert.match(refused, /id="run-resume"/);
	assert.match(renderCurrent(current({ running: false, exitCode: 130, planned: 0 })), /interrompue/);
});

// The little DOM that mountLaunch needs. The fields of a form are in `state` of the page, so a test fires events only.
function fakePage(answers: (path: string, body: unknown) => unknown) {
	const element = () => {
		const listeners: Record<string, (event: unknown) => unknown> = {};
		return { innerHTML: '', listeners, addEventListener: (name: string, run: (event: unknown) => unknown) => (listeners[name] = run), contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
	};
	const launchRoot = element();
	const runRoot = element();
	const focused: string[] = [];
	const requests: [string, unknown][] = [];
	const page = { listeners: {} as Record<string, () => void> };
	Object.assign(globalThis, {
		document: { querySelector: () => ({ content: 'token' }), getElementById: (id: string) => ({ focus: () => focused.push(id) }), activeElement: null, visibilityState: 'visible', addEventListener: (name: string, run: () => void) => (page.listeners[name] = run) },
		fetch: async (path: string, options: { body?: string }) => {
			const sent = options.body === undefined ? undefined : JSON.parse(options.body);
			requests.push([path, sent]);
			const value = await answers(path, sent);
			if (value instanceof Error) throw value;
			return { ok: true, status: 200, json: async () => value };
		}
	});
	const hashes: string[] = [];
	const launch = mountLaunch({ launchRoot, runRoot, onCurrent: () => {}, onEnd: () => {}, go: (hash: string) => hashes.push(hash) });
	const click = (root: typeof launchRoot, id: string) => root.listeners.click({ target: { closest: () => ({ id }) } });
	const change = (target: Record<string, unknown>) => launchRoot.listeners.change({ target: { dataset: {}, ...target } });
	const submit = () => launchRoot.listeners.submit({ preventDefault: () => {} });
	return { launch, launchRoot, runRoot, focused, requests, hashes, click, change, submit };
}
const idle = { running: false, log: [], done: 0, planned: 0, spent: 0, resumable: false };
const aPlan = { runs: 12, maxUsd: 24, gradersUsd: 6, key: 'the-key' };

test('the page starts the selection that its plan measured, once, with the key', async () => {
	const { launch, launchRoot, requests, hashes, click, submit } = fakePage((path) => (path === '/api/suites' ? [suite()] : path === '/api/campaigns/plan' ? aPlan : path === '/api/campaigns' ? { id: 'x' } : idle));
	await launch.showLaunch();
	assert.equal(requests.filter(([path]) => path === '/api/campaigns').length, 0);
	await submit();
	assert.match(launchRoot.innerHTML, /30,00 \$/);
	await Promise.all([click(launchRoot, 'launch-start'), click(launchRoot, 'launch-start')]);
	const starts = requests.filter(([path]) => path === '/api/campaigns');
	const plan = requests.find(([path]) => path === '/api/campaigns/plan')![1] as object;
	assert.deepEqual(starts.map(([, sent]) => sent), [{ ...plan, key: 'the-key' }]);
	assert.deepEqual(hashes, ['#running']);
});

test('a change during the plan drops the plan, and coming back to the page drops it too', async () => {
	let release = (_: unknown) => {};
	const { launch, launchRoot, requests, change, submit } = fakePage((path) => (path === '/api/suites' ? [suite()] : path === '/api/campaigns/plan' ? new Promise((done) => (release = done)) : idle));
	await launch.showLaunch();
	const submitted = submit();
	change({ dataset: { group: 'task' }, value: 'two', checked: false });
	release(aPlan);
	await submitted;
	assert.doesNotMatch(launchRoot.innerHTML, /launch-confirm/);
	assert.match(launchRoot.innerHTML, /sélection a changé/);
	const second = submit();
	release(aPlan);
	await second;
	assert.match(launchRoot.innerHTML, /launch-confirm/);
	await launch.showLaunch();
	assert.doesNotMatch(launchRoot.innerHTML, /launch-confirm/);
	assert.equal(requests.filter(([path]) => path === '/api/campaigns').length, 0);
});

test('a start that fails keeps the panel, shows the error and gives the focus back', async () => {
	const { launch, launchRoot, focused, click, submit } = fakePage((path) => (path === '/api/suites' ? [suite()] : path === '/api/campaigns/plan' ? aPlan : path === '/api/campaigns' ? new Error('refusé') : idle));
	await launch.showLaunch();
	await submit();
	await click(launchRoot, 'launch-start');
	assert.match(launchRoot.innerHTML, /refusé/);
	assert.equal(focused.at(-1), 'launch-start');
});

test('the polling goes on after a request that failed, and stops when the campaign ends', async (context) => {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	const answers: unknown[] = [current(), new Error('network'), current({ done: 4 }), idle];
	let count = 0;
	const { launch, runRoot } = fakePage(() => answers[count++]);
	const turn = () => new Promise((wake) => setImmediate(wake));
	await launch.refresh();
	context.mock.timers.tick(2000);
	await turn();
	assert.match(runRoot.innerHTML, /network/);
	context.mock.timers.tick(2000);
	await turn();
	assert.match(runRoot.innerHTML, /4 \/ 12/);
	assert.doesNotMatch(runRoot.innerHTML, /network/);
	context.mock.timers.tick(2000);
	await turn();
	assert.equal(count, 4);
	context.mock.timers.tick(20000);
	await turn();
	assert.equal(count, 4);
});

test('a first request that fails shows its error', async () => {
	const { launch, runRoot } = fakePage(() => new Error('no server'));
	await launch.showRun();
	assert.match(runRoot.innerHTML, /no server/);
});
