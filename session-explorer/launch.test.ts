import assert from 'node:assert/strict';
import { test } from 'node:test';

import { blockReason, estimate, normalize, renderConfirm, renderCurrent, renderLaunch, renderTask, sharedConfigs } from './viewer/launch.mjs';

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

test('normalize picks the first suite, every task, the first two shared configs, the first as reference, every grader, 3 runs', () => {
	assert.deepEqual(normalize([suite()], {}), { suite: 'hard', tasks: ['one', 'two'], configs: ['bare', 'harness'], reference: 'bare', graders: ['review'], runs: 3 });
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
	const stopping = renderCurrent(current({ stopping: true }));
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
