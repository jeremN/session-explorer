import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHash } from 'node:crypto';

import { findingKey } from '../core/labels.ts';
import { editsPaths, evalPath, findingText, metricCell, passPill, renderCampaign, renderCampaignList, renderEval, renderEvalOptions, niceMax, renderDistribution, progressText, renderGraders, renderPatch, renderQueueStatus, runProgress, renderRuns, renderWatch, testShares, toCsv, renderAB, renderRecheck, renderRerun } from '../session-explorer/viewer/evals.mjs';

const spread = (values: number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	return { n: values.length, median: sorted[sorted.length >> 1], min: sorted[0], max: sorted.at(-1), values };
};
const run = (id: string, config: string, extra: Record<string, unknown> = {}) => ({
	id,
	config,
	status: 'ok',
	sessionId: `sess-${id}`,
	wallSec: 120,
	acceptance: { passed: true },
	diff: { files: 1, added: 12, deleted: 3 },
	metrics: { cost: 0.5 },
	...extra
});
const sample = (name = 'baseline') => ({
	id: '20261113-142000-format-dollars',
	name: 'format-dollars',
	spent: 4.12,
	baseSha: '1a2b3c4d5e6f',
	spec: { task: { repo: '/home/me/repo' }, runs: 3 },
	configs: [
		{ name, model: 'sonnet', pass: { passed: 2, n: 3 }, metrics: { cost: spread([0.52, 0.94, 0.71]), errors: spread([0, 0, 0]), verified: spread([1, 0, 0]) } },
		{ name: 'terse', model: 'sonnet', pass: { passed: 3, n: 3 }, metrics: { cost: spread([0.4, 0.45, 0.61]), errors: spread([0, 0, 0]), verified: spread([1, 1, 1]) } }
	],
	runs: [run('baseline-1', name), run('terse-1', 'terse', { status: 'timeout', acceptance: { passed: false } }), run('baseline-2', name, { status: 'skipped', sessionId: undefined })]
});

test('a metric cell holds the median, the min-max text and one dot per counted run', () => {
	const html = metricCell(spread([0.52, 0.94, 0.71]), 'cost', { min: 0.4, max: 0.94 });
	assert.match(html, /0\.71/);
	assert.match(html, /0\.52–0\.94/);
	assert.equal(html.match(/<circle/g)?.length, 3);
	assert.equal(metricCell(spread([2, 2]), 'errors', { min: 2, max: 2 }).match(/<circle/g)?.length, 2);
});

test('the pass-rate pill is positive at 3/3, warning at 2/3, negative at 0/3', () => {
	assert.match(passPill({ passed: 3, n: 3 }), /data-tone="positive"[^>]*>3\/3</);
	assert.match(passPill({ passed: 2, n: 3 }), /data-tone="warning"[^>]*>2\/3</);
	assert.match(passPill({ passed: 0, n: 3 }), /data-tone="negative"[^>]*>0\/3</);
});

test('the best median of a row gets data-best, lower is better except for verified tasks', () => {
	const html = renderEval(sample());
	const cells = (label: string) => html.split(`<th scope="row">${label}</th>`)[1].split('</tr>')[0].split('<td');
	assert.match(cells('Coût ($)')[2], /data-best/);
	assert.doesNotMatch(cells('Coût ($)')[1], /data-best/);
	assert.match(cells('Tâches vérifiées')[2], /data-best/);
});

test('a metric row where every run has 0 is hidden', () => {
	const html = renderEval(sample());
	assert.doesNotMatch(html, /Erreurs/);
	assert.match(html, /Coût \(\$\)/);
});

test('the view is French, shows the totals and links a run to its session', () => {
	const html = renderEval(sample());
	assert.match(html, /format-dollars/);
	assert.match(html, /repo@1a2b3c4/);
	assert.match(html, /4\.12 \$ dépensés/);
	assert.match(html, /href="#sess-baseline-1"/);
	assert.match(html, /aria-label="Ouvrir la session du run baseline-1"/);
	assert.match(html, /délai dépassé/);
	assert.match(html, /ignoré/);
	assert.doesNotMatch(html, /href="#undefined"/);
});

test('a config name, an eval name and a run id with markup are escaped', () => {
	const evil = '<script>alert(1)</script>';
	const data = sample(evil);
	data.name = evil;
	data.runs[0].id = evil;
	const html = renderEval(data) + renderRuns(data) + renderEvalOptions([{ id: 'x', name: evil, generatedAt: '2026-11-13T14:20:00Z' }], 'x');
	assert.doesNotMatch(html, /<script>/);
	assert.match(html, /&lt;script&gt;/);
});

test('the option list marks the selected eval', () => {
	const html = renderEvalOptions([{ id: 'a', name: 'one', generatedAt: '2026-11-13T14:20:00Z' }, { id: 'b', name: 'two', generatedAt: '2026-11-12T14:20:00Z' }], 'b');
	assert.match(html, /<option value="b" selected>/);
	assert.doesNotMatch(html, /<option value="a" selected>/);
});

test('the eval view names a non-Claude agent, shows a cost under a cent, and a run with no cost', async () => {
	const { renderEval } = await import('../session-explorer/viewer/evals.mjs');
	const spread = (values: number[]) => ({ n: values.length, median: values[0], min: Math.min(...values), max: Math.max(...values), values });
	const html = renderEval({
		id: 'e', name: 'n', generatedAt: '2026-11-17T10:00:00Z', spent: 0, cliVersion: 'x', baseSha: 'abc', spec: { task: { prompt: 'p' } },
		configs: [{ name: 'cheap', agent: 'opencode', model: null, pass: { passed: 1, n: 1 }, metrics: { cost: spread([0.0025]) } }],
		runs: [{ id: 'cheap-1', config: 'cheap', status: 'ok', metrics: { errors: 0 } }]
	});
	assert.match(html, /cheap <small>opencode<\/small>/);
	assert.match(html, /0\.0025/);
	assert.match(html, /—/);
});

test('the test share shows per run, per config and in the header; an infra failure is neither a pass nor a test count', () => {
	const data = sample();
	data.runs = [
		run('baseline-1', 'baseline', { acceptance: { passed: false, tests: { passed: 27, total: 28 } } }),
		run('baseline-2', 'baseline', { acceptance: { passed: false, exitCode: 3, infra: true, tests: { passed: 0, total: 28 } } }),
		run('terse-1', 'terse', { acceptance: { passed: false, tests: { passed: 14, total: 28 } } })
	];
	const shares = testShares(data);
	assert.deepEqual(shares.map((spread) => spread?.values), [[27 / 28], [0.5]]);
	const html = renderEval(data);
	const row = html.split('<th scope="row">Tests passés</th>')[1].split('</tr>')[0].split('<td');
	assert.match(row[1], /data-best[^>]*><span class="ev-med">96 %/);
	assert.match(row[2], /50 %/);
	// 41 of 56 tests, the infra run left out.
	assert.match(html, /Tests passés<\/dt><dd[^>]*>73 %/);
	assert.match(html, /Échecs infra<\/dt><dd[^>]*>1</);
	assert.match(html, /data-tone="warning"[^>]*>infra</);
	assert.match(html, /27\/28/);
});

test('a rechecked run shows its earlier verdict, and a run with blocked hosts names them', () => {
	const html = renderRuns({
		runs: [run('a-1', 'a', { acceptance: { passed: true, tests: { passed: 28, total: 28 } }, rechecked: { at: '2026-11-22T10:00:00Z', previous: { passed: false, tests: { passed: 0, total: 28 } } }, blockedHosts: ['ab.chatgpt.com:443', '<x>:443'] })]
	});
	assert.match(html, /title="avant : échec 0\/28">revérifié</);
	assert.match(html, /2 hôtes bloqués/);
	assert.match(html, /title="ab\.chatgpt\.com:443, &lt;x&gt;:443"/);
});

test('the watch panel lists each watched file with its last verdict and a link to the measure', () => {
	assert.equal(renderWatch({}), '');
	const html = renderWatch({
		'CLAUDE.md-1': { hash: 'h', at: '2026-11-22T10:00:00Z', label: '~/repo/CLAUDE.md on task/sonnet', verdict: 'worse', evalDir: '/x/out/20261122-100000-task-diff' },
		'AGENTS.md-2': { hash: 'h', at: '2026-11-22T10:00:00Z' }
	});
	assert.match(html, /~\/repo\/CLAUDE\.md on task\/sonnet/);
	assert.match(html, /data-tone="negative"[^>]*>moins bien</);
	assert.match(html, /href="#evals\/20261122-100000-task-diff"/);
	// A file with a first copy and no measure yet: its name, no link.
	assert.match(html, /AGENTS\.md-2.*copie seule/);
});

test('the comparison has one row per grader: the runs with findings out of the graded runs', () => {
	const data = sample();
	assert.doesNotMatch(renderEval(data), /Constats/);
	Object.assign(data.configs[0], { grades: { review: { graded: 3, withFindings: 1, findings: 2, bySeverity: { minor: 2 } }, '<b>': { graded: 2, withFindings: 2, findings: 4, bySeverity: {} } } });
	Object.assign(data.configs[1], { grades: { review: { graded: 3, withFindings: 0, findings: 0, bySeverity: {} } } });
	const html = renderEval(data);
	const row = html.split('<th scope="row">Constats review</th>')[1].split('</tr>')[0].split('<td');
	assert.match(row[1], /data-tone="warning"[^>]*>1\/3</);
	assert.match(row[2], /data-tone="positive"[^>]*>0\/3</);
	const other = html.split('<th scope="row">Constats &lt;b&gt;</th>')[1].split('</tr>')[0].split('<td');
	assert.match(other[1], /data-tone="negative"[^>]*>2\/2</);
	assert.match(other[2], /—/);
	assert.doesNotMatch(html, /inconnu/);
	// A grade that cannot judge is out of the graded runs: the cell counts it apart.
	Object.assign(data.configs[1], { grades: { review: { graded: 2, withFindings: 0, findings: 0, bySeverity: {}, unknown: 1 } } });
	const unsure = renderEval(data).split('<th scope="row">Constats review</th>')[1].split('</tr>')[0].split('<td');
	assert.match(unsure[2], />0\/2<.*1 inconnu</);
});

test('a run with steps shows one band cell per step, by its class, and the panel has one legend', () => {
	const html = renderRuns({
		runs: [run('a-1', 'a', { steps: ['explore', 'edit', 'test-failed', 'edit', 'test'] }), run('a-2', 'a', { steps: ['lint', '<script>'] }), run('a-3', 'a')]
	});
	const band = html.split('<span class="ev-band"')[1].split('</span>')[0];
	assert.deepEqual([...band.matchAll(/data-step="([^"]+)"/g)].map((match) => match[1]), ['explore', 'edit', 'test-failed', 'edit', 'test']);
	assert.match(html, /aria-label="5 étapes"/);
	// An unknown class is drawn as other, never as markup.
	assert.doesNotMatch(html, /<script>/);
	assert.match(html.split('<span class="ev-band"')[2], /data-step="lint".*data-step="other"/);
	// The legend names the classes of the panel, once.
	assert.equal(html.match(/class="ev-legend"/g)?.length, 1);
	for (const label of ['exploration', 'édition', 'test en échec', 'lint', 'autre']) assert.match(html.split('class="ev-legend"')[1], new RegExp(label));
	assert.doesNotMatch(html.split('class="ev-legend"')[1], /installation/);
	// A run of an older eval has no steps.
	assert.match(html.split('<td>a-3</td>')[1].split('</tr>')[0], /<td>—<\/td>/);
	assert.doesNotMatch(renderRuns({ runs: [run('b-1', 'b')] }), /ev-legend/);
});

test('the comparison shows the medians of the behavior metrics and the runs that lint only at the end', () => {
	const data = sample();
	Object.assign(data.configs[0].metrics, { toolCalls: spread([6, 7, 9]), testFailures: spread([0, 1, 0]), firstContextTokens: spread([22000, 23000, 24000]), lintOnlyAtEnd: spread([1, 0]) });
	Object.assign(data.configs[1].metrics, { toolCalls: spread([10, 11, 12]), testFailures: spread([1, 1, 2]), firstContextTokens: spread([32000, 32000, 33000]), lintOnlyAtEnd: spread([1, 1, 1]) });
	const html = renderEval(data);
	const cells = (label: string) => html.split(`<th scope="row">${label}</th>`)[1].split('</tr>')[0].split('<td');
	assert.match(cells('Appels d’outils')[1], /data-best[^>]*><span class="ev-med">7</);
	assert.match(cells('Lancements de tests en échec')[1], /data-best/);
	assert.match(cells('Contexte initial')[2], /32\.0k/);
	assert.match(cells('Lint seulement à la fin')[1], />1\/2</);
	assert.match(cells('Lint seulement à la fin')[2], />3\/3</);
	// An eval without the behavior metrics has none of these rows.
	assert.doesNotMatch(renderEval(sample()), /Appels d’outils|Lint seulement/);
});

test('a config with edits shows the diff it measured in a collapsible block, escaped', () => {
	const data = sample();
	(data.configs[1] as Record<string, unknown>).editsPatch = 'configs/terse/1a2b3c4/edits.patch';
	const html = renderEval(data, { terse: 'diff --git a/AGENTS.md b/AGENTS.md\n-<b>old</b>\n+new\n' });
	const block = html.split('<details class="ev-edits"')[1].split('</details>')[0];
	assert.match(block, /<summary>terse · configs\/terse\/1a2b3c4\/edits\.patch<\/summary>/);
	assert.match(block, /<pre class="ev-patch">diff --git a\/AGENTS\.md b\/AGENTS\.md\n<del>-&lt;b&gt;old&lt;\/b&gt;<\/del>\n<ins>\+new<\/ins>\n<\/pre>/);
	assert.equal(html.match(/<details class="ev-edits"/g)?.length, 1);
	// A patch the viewer could not read says so.
	assert.match(renderEval(data), /<pre class="ev-patch">diff illisible : configs\/terse\/1a2b3c4\/edits\.patch<\/pre>/);
	// An eval without edits has no such panel.
	assert.doesNotMatch(renderEval(sample()), /ev-edits|Variantes/);
	assert.deepEqual(editsPaths(data), { terse: 'configs/terse/1a2b3c4/edits.patch' });
});


const cell = (diff: number, ci: [number, number], cost: number, costCi: [number, number]) => ({ n: { config: 6, reference: 6 }, pass: { config: { passed: 5, n: 6 }, reference: { passed: 3, n: 6 }, diff, p: 0.2, ci, power: 40 }, metrics: { cost: { config: 1, reference: 2, n: { config: 6, reference: 6 }, diff: cost, p: 0.03, ci: costCi } }, graders: {} });
const campaign = () => ({
	id: '20261126-100000-cmp',
	name: 'cmp',
	status: 'done',
	reference: 'base',
	spent: 12.5,
	configs: ['base', 'tested'],
	specs: [
		{ name: 'alpha', evalId: '20261126-100000-cmp-alpha' },
		{ name: '<b>beta', evalId: 'x' }
	],
	results: [{ spec: 'alpha', id: 'base-1', config: 'base', status: 'ok', attempts: 1, costUsd: 1 }],
	report: {
		reference: 'base',
		resamples: 1000,
		seed: 1,
		specs: ['alpha', '<b>beta'],
		configs: [{ name: 'tested', perSpec: { alpha: cell(0.33, [0.1, 0.5], -1, [-1.2, -0.8]), '<b>beta': cell(-0.16, [-0.4, 0.1], 0.5, [-0.1, 0.9]) }, pooled: cell(0.2, [0.05, 0.35], -0.4, [-0.6, -0.2]) }]
	}
});

test('an eval path keeps its slashes and encodes each segment', () => {
	assert.equal(evalPath('20261126-100000-task'), '20261126-100000-task');
	assert.equal(evalPath('campaigns/20261126-100000-cmp/a b'), 'campaigns/20261126-100000-cmp/a%20b');
});

test('the campaign view has one row per config, a column per spec and a pooled column', () => {
	const html = renderCampaign(campaign());
	assert.equal(html.match(/<tbody>[\s\S]*<\/tbody>/)![0].match(/<tr>/g)?.length, 1);
	const head = html.split('<thead>')[1].split('</thead>')[0];
	assert.match(head, />alpha</);
	assert.match(head, /&lt;b&gt;beta/);
	assert.match(head, /Cumul/);
	assert.doesNotMatch(html, /<b>beta/);
	assert.match(html, /tested/);
	// A cell: the pass rate difference with its interval, and the cost difference with its interval.
	assert.match(html, /\+33 pts/);
	assert.match(html, /\[\+10, \+50\]/);
	assert.match(html, /−1\.00 \$/);
	// Each spec column links to the eval view of its folder.
	assert.match(html, /href="#evals\/campaigns\/20261126-100000-cmp\/alpha"/);
	assert.match(html, /réf\. base/);
});

test('a difference whose interval leaves zero has a tone, and one that holds zero has none', () => {
	const html = renderCampaign(campaign());
	// Pass rate up with an interval above 0: positive. Cost down with an interval below 0: positive too.
	const alpha = html.split('<tbody>')[1].split('<td')[1];
	assert.match(alpha, /data-tone="positive"[^>]*>\+33 pts/);
	assert.match(alpha, /data-tone="positive"[^>]*>−1\.00 \$/);
	const beta = html.split('<tbody>')[1].split('<td')[2];
	assert.match(beta, /data-tone="neutral"[^>]*>−16 pts/);
});

test('a campaign cell names each line, gives its p-value, adds tool calls, and never prints a negative zero', () => {
	const data = campaign();
	const pooled = data.report.configs[0].pooled as ReturnType<typeof cell> & { metrics: Record<string, unknown> };
	pooled.metrics.toolCalls = { config: 6.5, reference: 6, n: { config: 6, reference: 6 }, diff: 0.33, p: 0.7046, ci: [-1.17, 1.83] };
	pooled.metrics.cost = { config: 0.265, reference: 0.26, n: { config: 6, reference: 6 }, diff: -0.001, p: 0.2012, ci: [-0.02, 0.01] };
	const html = renderCampaign(data);
	const cumul = html.split('<tbody>')[1].split('<td').at(-1)!.split('</td>')[0];
	assert.match(cumul, /réussite/);
	assert.match(cumul, /coût/);
	assert.match(cumul, /appels/);
	assert.match(cumul, /p 0\.20/);
	assert.match(cumul, /p 0\.70/);
	assert.match(cumul, /\+0\.3/);
	assert.match(cumul, /\[−1\.2, \+1\.8\]/);
	// A difference that rounds to zero has no minus sign.
	assert.doesNotMatch(cumul, /−0\.00/);
	assert.match(cumul, /\+0\.00 \$/);
	// A spec cell without tool calls has no "appels" line.
	assert.doesNotMatch(html.split('<tbody>')[1].split('<td')[1], /appels/);
});

test('a campaign cell gives the findings per run of each grader, and skips a grader saved without the count', () => {
	const data = campaign();
	const pooled = data.report.configs[0].pooled as ReturnType<typeof cell> & { graders: Record<string, unknown> };
	const flags = { config: { flagged: 6, n: 10 }, reference: { flagged: 9, n: 10 }, diff: -0.3, p: 0.3, ci: [-0.6, 0] };
	pooled.graders = { 'review-<lite>': { ...flags, findings: { config: 0.6, reference: 1.4, diff: -0.8, p: 0.057, ci: [-1.5, -0.2] } }, old: flags };
	const cumul = renderCampaign(data).split('<tbody>')[1].split('<td').at(-1)!.split('</td>')[0];
	assert.match(cumul, /constats review-&lt;lite&gt;<\/span> <span class="pill" data-tone="positive">−0\.80<\/span> <span class="ev-range">\[−1\.50, −0\.20\]<\/span> <span class="ev-range">p 0\.06/);
	assert.doesNotMatch(cumul, /constats old/);
	// One grid per cell, one row per line: the label, the difference, the interval and the p line up.
	assert.match(cumul, /^>?<div class="ev-cg"><div class="ev-cl"><span class="ev-range">réussite<\/span>/);
	assert.match(cumul, /<div class="ev-cl ev-wide"><span class="ev-range">\d+\/\d+ contre \d+\/\d+<\/span><\/div><\/div>$/);
	assert.doesNotMatch(cumul, /inconnu/);
	// The grades that cannot judge are out of the counts: the cell names them.
	pooled.graders = { review: { ...flags, unknown: { config: 2, reference: 0 } } };
	const unsure = renderCampaign(data).split('<tbody>')[1].split('<td').at(-1)!.split('</td>')[0];
	assert.match(unsure, /review : 2 contre 0 inconnus, hors des comptes/);
});

test('a campaign with no report says so, and the list links each campaign', () => {
	const bare = campaign();
	delete (bare as { report?: unknown }).report;
	assert.match(renderCampaign(bare), /Pas de rapport/);
	assert.equal(renderCampaignList([]), '');
	const list = renderCampaignList([{ id: '20261126-100000-cmp', name: 'c<mp', generatedAt: '2026-11-26T10:00:00Z', status: 'interrupted', specs: ['a', 'b'], configs: ['base', 'tested'], reference: 'base', runs: 8, cost: 3.2 }]);
	assert.match(list, /href="#evals\/campaigns\/20261126-100000-cmp"/);
	assert.match(list, /c&lt;mp/);
	assert.match(list, /interrompue/);
});

test('the runs panel shows an interrupted run with its own label', () => {
	const data = sample();
	data.runs.push(run('terse-2', 'terse', { status: 'interrupted', sessionId: undefined }));
	assert.match(renderRuns(data), /interrompu/);
});

test('the note of an acceptance shows next to its verdict, escaped', () => {
	const html = renderRuns({ runs: [run('a-1', 'a', { acceptance: { passed: false, note: 'no test <counted>' } }), run('a-2', 'a', { acceptance: { passed: true } })] });
	assert.match(html, /title="no test &lt;counted&gt;">note</);
	assert.equal(html.split('>note<').length, 2);
});

test('a failed run names its failing tests and offers its log; a run from the cache has no log here', () => {
	const failed = (names?: string[], extra = {}) => ({ acceptance: { passed: false, ...(names ? { failed: names } : {}) }, ...extra });
	const html = renderRuns({ runs: [run('a-1', 'a', failed(['x.test.ts > <img src=x>', 'two'])), run('a-2', 'a', failed()), run('a-3', 'a', failed(undefined, { cached: { evalId: 'e', id: 'a-1' } })), run('a-4', 'a')] }, 'campaigns/c/al pha');
	const rows = html.split('<tbody>')[1].split('<tr>').slice(1);
	assert.match(rows[0], /2 tests en échec/);
	assert.match(rows[0], /x\.test\.ts &gt; &lt;img src=x&gt;/);
	assert.doesNotMatch(html, /<img/);
	assert.match(rows[0], /data-log="evals\/campaigns\/c\/al%20pha\/runs\/a-1\/acceptance\.log"/);
	assert.doesNotMatch(rows[1], /en échec/);
	assert.match(rows[1], /data-log=/);
	assert.doesNotMatch(rows[2], /data-log=/);
	assert.doesNotMatch(rows[3], /data-log=/);
	// Without the folder of the eval, no log.
	assert.doesNotMatch(renderRuns({ runs: [run('a-1', 'a', failed())] }), /data-log=/);
	// One disclosure per check: the failing tests and the log, so the row stays on one line.
	assert.equal(rows[0].split('<details').length, 2);
	assert.match(rows[0], /<summary>2 tests en échec · journal<\/summary>/);
	assert.match(rows[1], /<summary>journal<\/summary>/);
	assert.doesNotMatch(renderRuns({ runs: [run('a-1', 'a', failed())] }), /<details/);
});

const evaluated = () => ({
	...sample(),
	spec: { name: 'alpha', task: { repo: '/r', summary: 'Adds <b> prices.', prompt: 'Do <i>it</i>', hiddenTests: { commit: 'c', paths: ['test/a.test.ts'] }, acceptance: { command: 'pnpm test' } }, configs: [{ name: 'baseline', description: 'The plain agent.' }, { name: 'terse' }], graders: [{ name: 'review', kind: 'command', description: 'Reads the <u>diff</u>.' }, { name: 'bare', kind: 'command' }], runs: 3 },
	configs: [{ ...sample().configs[0], editsPatch: 'configs/base line/abc/edits.patch' }, sample().configs[1]]
});

test('the eval view says what is evaluated: task, check, hidden tests, configs and graders', () => {
	const html = renderEval(evaluated(), {}, 'e 1');
	const panel = html.split('<h3>Ce qui est évalué</h3>')[1].split('</section>')[0];
	for (const text of ['Adds &lt;b&gt; prices.', 'Do &lt;i&gt;it&lt;/i&gt;', 'test/a.test.ts', 'pnpm test', 'The plain agent.', 'Reads the &lt;u&gt;diff&lt;/u&gt;.']) assert.ok(panel.includes(text), text);
	// terse and the grader bare have no description.
	assert.equal(panel.match(/pas de description/g)?.length, 2);
	assert.match(panel, /href="evals\/e%201\/configs\/base%20line\/abc\/edits\.patch"/);
	// An older eval with no prompt in its spec has no panel.
	assert.doesNotMatch(renderEval(sample()), /Ce qui est évalué/);
});

test('the campaign view opens with one verdict per config, then what is evaluated, then the numbers', () => {
	const ev = evaluated();
	ev.spec.configs.push({ name: 'base' }, { name: 'tested' }, { name: 'left-out' });
	const html = renderCampaign(campaign(), { alpha: ev });
	const at = ['<h3>Verdict</h3>', '<h3>Ce qui est évalué</h3>', '<h3>Comparaison à la référence</h3>'].map((title) => html.indexOf(title));
	assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
	assert.match(html, /<li>.*tested.* coûte 0,40 \$ de moins par run/);
	assert.match(html, /<dt>tested<\/dt>/);
	// The campaign ran two of the configs of the spec.
	assert.doesNotMatch(html, /left-out/);
	// Without the evals, the verdict stays.
	assert.match(renderCampaign(campaign()), /<h3>Verdict<\/h3>/);
	assert.doesNotMatch(renderCampaign(campaign()), /Ce qui est évalué/);
});

test('a campaign cell names the most frequent failing test of its config, and the verdict tells the infra failures', () => {
	const ev = evaluated();
	const fails = (failed: string[], extra = {}) => ({ acceptance: { passed: false, failed, ...extra } });
	ev.runs = [run('t-1', 'tested', fails(['one', 'two <b>'])), run('t-2', 'tested', fails(['two <b>'])), run('t-3', 'tested'), run('b-1', 'base', fails(['three'])), run('t-4', 'tested', { acceptance: { passed: false, infra: true } })];
	const html = renderCampaign(campaign(), { alpha: ev });
	const cells = html.split('<tbody>')[1].split('<td');
	assert.match(cells[1], /échoue surtout sur : <span title="two &lt;b&gt;">two &lt;b&gt;<\/span> \(2 runs sur 3\)/);
	assert.doesNotMatch(cells[2], /échoue surtout/);
	assert.match(html, /1 panne d’infra compte comme un échec/);
	// A report that leaves them out says so.
	const data = campaign();
	(data.report.configs[0].pooled.pass as Record<string, unknown>).infra = { config: 1, reference: 1 };
	const out = renderCampaign(data, { alpha: ev });
	// An agent can make its check fail this way: the sentence gives the worst case.
	assert.match(out, /2 pannes d’infra écartées du calcul de la réussite : à revérifier \(comptées en échec : 5\/7 contre 3\/7\)\./);
	assert.doesNotMatch(out, /comme un échec/);
});

test('each help button of the campaign view has its definition in the glossary', async () => {
	const { renderGlossary } = await import('../session-explorer/viewer/glossary.mjs');
	const definitions = renderGlossary();
	const targets = [...(renderCampaign(campaign()) + renderEval({ ...sample(), configs: [{ ...sample().configs[0], grades: { review: { graded: 1, withFindings: 1, findings: 2 } } }] })).matchAll(/popovertarget="([^"]+)"/g)].map((match) => match[1]);
	assert.ok(targets.length >= 8);
	for (const id of targets) assert.ok(definitions.includes(`id="${id}"`), id);
	const ids = [...definitions.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
	assert.equal(new Set(ids).size, ids.length);
});

test('each expectation has a row in the comparison, a failed rule shows under its run, and a campaign cell has a line per rule', () => {
	const data = sample();
	assert.doesNotMatch(renderEval(data), /Règle/);
	Object.assign(data.configs[0], { expectations: { '<tests>': { passed: 1, n: 2, unknown: 1 } } });
	const html = renderEval(data);
	const row = html.split('<th scope="row">Règle &lt;tests&gt;</th>')[1].split('</tr>')[0].split('<td');
	assert.match(row[1], /data-tone="warning"[^>]*>1\/2<.*1 inconnu</);
	assert.match(row[2], /—/);
	const runs = renderRuns({ ...data, runs: [run('a-1', 'baseline', { steps: ['edit'], expectations: { '<tests>': { pass: false, reason: 'fail, testRuns 0 (min 1)', origin: 'spec' }, ok: { pass: true, reason: 'pass', origin: 'spec' } } })] }, 'x');
	assert.match(runs, /1 règle non tenue<\/summary><ul class="la-list"><li>&lt;tests&gt; : fail, testRuns 0 \(min 1\)<\/li><\/ul>/);
	assert.doesNotMatch(renderRuns({ ...data, runs: [run('a-1', 'baseline', { steps: ['edit'] })] }, 'x'), /non tenue/);
	const camp = campaign();
	const pooled = camp.report.configs[0].pooled as Record<string, unknown>;
	pooled.expectations = { tested: { config: { passed: 8, n: 10 }, reference: { passed: 2, n: 10 }, diff: 0.6, p: 0.02, ci: [0.3, 0.9] } };
	const cumul = renderCampaign(camp).split('<tbody>')[1].split('<td').at(-1)!.split('</td>')[0];
	assert.match(cumul, /règle tested<\/span> <span class="pill" data-tone="[a-z]+">\+60 pts<\/span>/);
});

test('findingText: the page hashes the same text as core/labels.ts, so its key matches', () => {
	for (const finding of [{ severity: 'minor', summary: 'é <b> "x"', file: 'src/a.js', line: 3, sample: 2 }, { severity: 'minor', summary: 'no place' }]) {
		assert.equal(createHash('sha256').update(findingText(finding)).digest('hex').slice(0, 16), findingKey(finding));
	}
});

// One row per run. The person labels each finding of the graders: relevant, or not relevant with a reason.
test('renderGraders: one row per graded run, the choice of the current grade, escaped findings', () => {
	const evil = '<img src=x onerror=alert(1)>';
	const finding = (summary: string) => ({ severity: 'important', summary, file: 'src/a.js', line: 4, sample: 0 });
	const ev = {
		runs: [
			{ id: 'r1', config: 'a', grades: { review: { status: 'ok', id: 'g1', flagged: true, findings: [finding(evil), finding('b')] }, lint: { status: 'ok', id: 'l1', flagged: false, findings: [] } } },
			{ id: 'r2', config: 'a', grades: { review: { status: 'error', id: 'g2', findings: [finding('c')] } } },
			{ id: 'r3', config: 'b' }
		]
	};
	const labels = [
		{ run: 'r1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 0, key: 'k', verdict: 'relevant', note: 'a "note"', at: 'x' },
		{ run: 'r1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 1, key: 'k', verdict: 'not-relevant', reason: 'theoretical', at: 'x' },
		{ run: 'r1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect', at: 'x' }
	];
	const html = renderGraders(ev, labels);
	assert.match(html, /<h3>Correcteurs<\/h3>/);
	assert.equal((html.match(/<tr id="lq-/g) ?? []).length, 2, 'a run with no grade has no row');
	assert.ok(!html.includes(evil), 'the summary is escaped');
	assert.equal((html.match(/data-verdict="relevant" aria-pressed="true"/g) ?? []).length, 1);
	assert.match(html, /<option value="theoretical" selected>/);
	assert.match(html, /value="a &quot;note&quot;"/);
	assert.match(html, /à signaler · 1 pertinent/);
	assert.match(html, /1 run entièrement jugé/);
	assert.ok(!html.includes('défaut réel'), 'no run verdict any more');
	assert.match(html, /data-bulk="/, 'a grader with several findings has a bulk button');
	// A grade that is not ok shows its findings with no choice: there is nothing to judge.
	const r2 = html.split('<tr id="lq-r2"')[1];
	assert.ok(!r2.split('</tr>')[0].includes('ev-reason'));
	assert.equal(renderGraders({ runs: [{ id: 'r1' }] }), '');
	assert.match(renderGraders({ runs: [{ id: 'r1', grades: { review: { status: 'ok', id: 'g', unknown: 'no diff to judge', findings: [] } } }] }, []), /inconnu/);
	assert.match(renderEval(sample()), /Runs/);
});

test('runProgress and progressText: the findings left, then "à signaler" or "rien de pertinent"', () => {
	const run = { id: 'r1', grades: { review: { status: 'ok', id: 'g1', findings: [{ summary: 'a' }, { summary: 'b' }] }, old: { status: 'error', id: 'o', findings: [{ summary: 'c' }] } } };
	const label = (finding: number, verdict: string, gradeId = 'g1') => ({ run: 'r1', grader: 'review', gradeId, level: 'finding', finding, key: 'k', verdict, at: 'x' });
	assert.equal(progressText(runProgress(run, [label(0, 'relevant'), label(1, 'relevant', 'stale')])), '1/2 constats jugés');
	assert.equal(progressText(runProgress(run, [label(0, 'not-relevant'), label(1, 'false')])), 'rien de pertinent');
	assert.equal(progressText(runProgress(run, [label(0, 'real'), label(1, 'relevant')])), 'à signaler · 2 pertinents');
	assert.equal(progressText(runProgress({ id: 'r2', grades: {} }, [])), 'aucun constat');
});

test('renderGraders with a queue: only the queued runs, in order, the stratum once every finding is judged', () => {
	const grade = (id: string) => ({ status: 'ok', id, flagged: true, findings: [{ severity: 'minor', summary: 's' }] });
	const ev = { runs: ['r1', 'r2', 'r3'].map((id) => ({ id, config: 'a', grades: { review: grade(`g-${id}`) } })) };
	const queue = [
		{ eval: 'spec', run: 'r3', stratum: 'disagreement', index: 0, total: 4 },
		{ eval: 'spec', run: 'r1', stratum: 'random', index: 2, total: 4 }
	];
	const labels = [{ run: 'r1', grader: 'review', gradeId: 'g-r1', level: 'finding', finding: 0, key: 'k', verdict: 'relevant', at: 'x' }];
	const html = renderGraders(ev, labels, { queue, status: '<p class="ev-queue">q</p>' });
	assert.deepEqual(
		[...html.matchAll(/<tr id="lq-([^"]+)"/g)].map((match) => match[1]),
		['r3', 'r1']
	);
	assert.match(html, /1\/4<\/small> <small class="ev-stratum" hidden>désaccord/, 'no hint before the findings are judged');
	assert.match(html, /3\/4<\/small> <small class="ev-stratum">tirage/);
	assert.match(html, /<p class="ev-queue">q<\/p>/);
});

test('renderQueueStatus: the count of labelled runs and a link to the next one', () => {
	const queue = [
		{ eval: 'one', run: 'r1', stratum: 'random' },
		{ eval: 'two', run: 'r <2>', stratum: 'disagreement' }
	];
	const html = renderQueueStatus(queue, new Set(['one\u0000r1']), 'campaigns/c1');
	assert.match(html, /1\/2 runs étiquetés/);
	assert.match(html, /href="#evals\/campaigns\/c1\/two" data-next-run="r &lt;2&gt;"/);
	assert.ok(!html.includes('disagreement') && !html.includes('désaccord'), 'the line tells no stratum');
	assert.match(renderQueueStatus(queue, new Set(['one\u0000r1', 'two\u0000r <2>']), 'campaigns/c1'), /File terminée/);
	assert.match(renderQueueStatus([{ eval: '', run: 'r1', stratum: 'random' }], new Set(), 'e1'), /href="#evals\/e1"/);
	assert.match(html, /class="btn ev-next"[^>]*>Run suivant : r &lt;2&gt; \(two\)/);
});

test('renderEval with a work queue puts the labeling panel right after the header', () => {
	const data = sample();
	const ev = { ...data, runs: data.runs.map((item) => ({ ...item, grades: { review: { status: 'ok', id: 'g-' + item.id, flagged: false, findings: [] } } })) };
	const queue = [{ eval: '', run: 'baseline-1', stratum: 'random', index: 0, total: 1 }];
	const queued = renderEval(ev, {}, undefined, [], { queue, status: '<p class="ev-queue">q</p>' });
	assert.ok(queued.indexOf('<h3>Correcteurs</h3>') < queued.indexOf('<h3>Comparaison</h3>'));
	assert.equal(queued.split('<h3>Correcteurs</h3>').length, 2, 'the panel shows once');
	const plain = renderEval(ev);
	assert.ok(plain.indexOf('<h3>Correcteurs</h3>') > plain.indexOf('<h3>Runs</h3>'));
});

test('renderGraders with a base: a diff row under each run, the cached run reads the diff of the run it reuses', () => {
	const grades = { review: { status: 'ok', id: 'g', findings: [] } };
	const ev = { runs: [{ id: 'r1', diff: { added: 3, deleted: 1 }, grades }, { id: 'r2', cached: { evalId: 'other', id: 'x 1' }, grades }] };
	const html = renderGraders(ev, [], { base: 'campaigns/c/task' });
	assert.match(html, /data-diff="evals\/campaigns\/c\/task\/runs\/r1\/diff\.patch"/);
	assert.match(html, /\+3 −1/);
	assert.match(html, /data-diff="evals\/campaigns\/c\/other\/runs\/x%201\/diff\.patch"/);
	assert.doesNotMatch(renderGraders(ev, []), /ev-diff/, 'no base, no diff row');
});

test('renderPatch: added lines in ins, deleted lines in del, the file headers plain and escaped', () => {
	assert.equal(renderPatch('--- a/x\n+++ b/x\n-<a>\n+b'), '--- a/x\n+++ b/x\n<del>-&lt;a&gt;</del>\n<ins>+b</ins>');
});

test('niceMax: the first round value at or above the max', () => {
	assert.deepEqual([0, 0.7, 1, 1.3, 2.2, 3, 7, 870].map(niceMax), [1, 1, 1, 2, 2.5, 5, 10, 1000]);
});

test('renderDistribution: a strip per config and metric, the median, filled and hollow dots by the check', () => {
	const run = (id: string, config: string, cost: number, passed: boolean) => ({ id, config, status: 'ok', wallSec: 60, metrics: { cost }, acceptance: { passed } });
	const ev = { configs: [{ name: 'base' }, { name: 'terse' }], runs: [run('b1', 'base', 1, true), run('b2', 'base', 3, false), run('t1', 'terse', 2, true), { id: 's', config: 'terse', status: 'skipped' }] };
	const html = renderDistribution(ev);
	assert.match(html, /<figcaption>Coût<\/figcaption>/);
	assert.match(html, /aria-label="Coût par run\. base : médiane 2\.00 \$, terse : médiane 2\.00 \$\."/);
	assert.match(html, /data-state="fail" style="left:60\.00%/, 'cost 3 on an axis to 5');
	assert.doesNotMatch(html, /Appels/, 'a metric with no value has no figure');
	assert.equal(renderDistribution({ configs: [], runs: [] }), '');
});

test('toCsv: quotes a field with a comma, a quote or a line break, and ends each row with CRLF', () => {
	assert.equal(toCsv([['run', 'cost'], ['base-1', '0,81 $'], ['say "hi"', 'a\nb'], [undefined, 3]]), 'run,cost\r\nbase-1,"0,81 $"\r\n"say ""hi""","a\nb"\r\n,3\r\n');
});

test('toCsv: a field that would run as a formula gets a quote in front; a signed number does not', () => {
	assert.equal(toCsv([['=HYPERLINK("x")', '-0.5', '+12 %', '@SUM(A1)', '-rm']]), '"\'=HYPERLINK(""x"")",-0.5,+12 %,\'@SUM(A1),\'-rm\r\n');
});

test('renderAB: A is the first run, B the first run of another config; the gap of B against A takes the good or bad tone', () => {
	const run = (id: string, config: string, cost: number, passed: boolean) => ({ id, config, status: 'ok', wallSec: 100, sessionId: 's-' + id, acceptance: { passed, tests: { passed: passed ? 2 : 1, total: 2 } }, metrics: { cost, toolCalls: 10 } });
	const ev = { runs: [run('base-1', 'base', 1, true), run('base-2', 'base', 1, true), run('terse-1', 'terse', 0.5, false)] };
	const html = renderAB(ev, 'e1');
	assert.match(html, /A · base-1/);
	assert.match(html, /B · terse-1/);
	assert.match(html, /data-tone="positive">−0\.50 \$/);
	assert.match(html, /evals\/e1\/runs\/terse-1\/diff\.patch/);
	assert.match(renderAB(ev, 'e1', 'base-2', 'base-1'), /B · base-1/);
	assert.equal(renderAB({ runs: [ev.runs[0]] }), '');
});

test('renderRecheck: a panel only when a run failed its check for an infra reason; a run that never ran does not count', () => {
	assert.equal(renderRecheck({ runs: [{ id: 'a', status: 'ok', acceptance: { passed: false } }, { id: 'b', status: 'skipped', acceptance: { infra: true } }] }), '');
	const html = renderRecheck({ runs: [{ id: 'a', status: 'ok', acceptance: { infra: true } }, { id: 'c', status: 'error', acceptance: { infra: true } }] });
	assert.match(html, /Revérifier 2 runs/);
	assert.match(html, /\(a, c\)/);
});

test('renderRerun: transient errors and budget skips of a campaign that does not run; never a failed check or a timeout', () => {
	const evals = {
		alpha: { runs: [{ id: 'base-1', status: 'error', transient: true }, { id: 'base-2', status: 'error' }, { id: 'base-3', status: 'timeout' }, { id: 'base-4', status: 'ok', acceptance: { passed: false } }] },
		beta: { runs: [{ id: 'terse-1', status: 'skipped', note: 'the campaign budget would pass' }, { id: 'terse-2', status: 'skipped', note: 'other' }] }
	};
	const html = renderRerun({ id: 'c1', status: 'done' }, evals);
	assert.match(html, /2 runs \(alpha base-1, beta terse-1\)/);
	assert.match(html, /data-campaign="c1"/);
	assert.equal(renderRerun({ id: 'c1', status: 'running' }, evals), '');
	assert.equal(renderRerun({ id: 'c1', status: 'done' }, { alpha: { runs: [{ id: 'x', status: 'timeout' }] } }), '');
});
