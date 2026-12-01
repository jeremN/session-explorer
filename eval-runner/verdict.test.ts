import assert from 'node:assert/strict';
import { test } from 'node:test';

import { smallestEffect, verdictOf } from '../session-explorer/viewer/verdict.mjs';

const pass = (config: [number, number], reference: [number, number], diff: number, p: number, ci: [number, number], power?: number) => ({ config: { passed: config[0], n: config[1] }, reference: { passed: reference[0], n: reference[1] }, diff, p, ci, ...(power === undefined ? {} : { power }) });
const metric = (diff: number, p: number, ci: [number, number]) => ({ config: 1, reference: 1, n: { config: 25, reference: 25 }, diff, p, ci });
const none = metric(0, 1, [0, 0]);
const flat = pass([20, 25], [20, 25], 0, 1, [-0.2, 0.2]);
const cell = (extra: Record<string, unknown> = {}) => ({ n: { config: 25, reference: 25 }, pass: flat, metrics: { cost: none, toolCalls: none }, graders: {}, ...extra });
const findings = (diff: number, p: number, ci: [number, number]) => ({ config: { flagged: 1, n: 25 }, reference: { flagged: 2, n: 25 }, diff: 0, p: 1, ci: [0, 0], findings: { config: 1, reference: 1, diff, p, ci } });

test('a net result comes first, then the trend, then the measures with no difference', () => {
	const verdict = verdictOf('hook', cell({ metrics: { cost: metric(0.43, 0.001, [0.2, 0.6]), toolCalls: metric(-0.5, 0.8, [-4, 3]) }, graders: { review: findings(-0.48, 0.057, [-1.5, -0.2]) } }));
	assert.equal(verdict.level, 'net');
	assert.ok(verdict.text.startsWith('hook coûte 0,43 $ de plus par run et tend à avoir moins de remarques review (−0,48 par run), à confirmer, sans écart mesurable sur la réussite ni les appels d’outils. '), verdict.text);
});

test('the levels: net needs both the interval and p < 0.05, a trend needs p < 0.20', () => {
	const level = (p: number, ci: [number, number]) => verdictOf('x', cell({ metrics: { cost: metric(0.4, p, ci) } })).level;
	assert.equal(level(0.049, [0.1, 0.7]), 'net');
	assert.equal(level(0.05, [0.1, 0.7]), 'trend');
	assert.equal(level(0.01, [0, 0.7]), 'trend');
	// A bound that is 0 but for the rounding of the machine.
	assert.equal(level(0.01, [6.6e-17, 0.7]), 'trend');
	assert.equal(level(0.199, [-0.1, 0.7]), 'trend');
	assert.equal(level(0.2, [-0.1, 0.7]), 'none');
	// No difference is no result, whatever p says.
	assert.equal(verdictOf('x', cell({ metrics: { cost: metric(0, 0.01, [0, 0]) } })).level, 'none');
});

test('each measure has its words in both directions', () => {
	const text = (extra: Record<string, unknown>) => verdictOf('x', cell(extra)).text;
	assert.match(text({ pass: pass([24, 25], [12, 25], 0.48, 0.001, [0.2, 0.7]) }), /^x réussit plus souvent \(\+48 points\)/);
	assert.match(text({ pass: pass([12, 25], [24, 25], -0.48, 0.001, [-0.7, -0.2]) }), /^x réussit moins souvent \(−48 points\)/);
	assert.match(text({ metrics: { cost: metric(-1, 0.001, [-2, -0.5]) } }), /^x coûte 1,00 \$ de moins par run/);
	assert.match(text({ metrics: { cost: metric(0.004, 0.001, [0.001, 0.006]) } }), /^x coûte 0,0040 \$ de plus/);
	assert.match(text({ metrics: { toolCalls: metric(1, 0.1, [-1, 2]) } }), /^x tend à faire 1 appel d’outil de plus par run, à confirmer/);
	assert.match(text({ metrics: { toolCalls: metric(-2.5, 0.001, [-3, -1]) } }), /^x fait 2,5 appels d’outils de moins par run/);
	assert.match(text({ graders: { review: findings(0.5, 0.001, [0.2, 0.8]) } }), /^x a plus de remarques review \(\+0,5 par run\)/);
	// A report saved before the count of findings: the share of flagged runs.
	const flags = { config: { flagged: 20, n: 25 }, reference: { flagged: 5, n: 25 }, diff: 0.6, p: 0.001, ci: [0.3, 0.8] };
	assert.match(text({ graders: { old: flags } }), /^x a plus de runs avec remarques old \(\+60 points\)/);
});

test('several trends share one verb, and no difference at all is one sentence', () => {
	const both = verdictOf('x', cell({ metrics: { cost: metric(0.1, 0.1, [-0.1, 0.2]), toolCalls: metric(3, 0.1, [-1, 5]) } })).text;
	assert.match(both, /^x tend à coûter 0,10 \$ de plus par run et à faire 3 appels d’outils de plus par run, à confirmer, sans écart mesurable sur la réussite\. /);
	assert.match(verdictOf('x', cell()).text, /^x ne montre pas d’écart mesurable sur la réussite, le coût ni les appels d’outils\. /);
	assert.match(verdictOf('x', cell({ metrics: {} })).text, /^x ne montre pas d’écart mesurable sur la réussite\. /);
});

test('the sample clause: the runs for the observed difference, else the smallest visible effect', () => {
	const last = (extra: Record<string, unknown>) => verdictOf('x', cell(extra)).text.split('. ').at(-1);
	assert.equal(last({ pass: pass([24, 25], [12, 25], 0.48, 0.001, [0.2, 0.7]) }), '25 runs contre 25.');
	assert.equal(last({ pass: pass([22, 25], [20, 25], 0.08, 0.7, [-0.1, 0.3], 190) }), '25 runs contre 25 : pour confirmer l’écart de réussite (+8 points), il faudrait environ 190 runs par config.');
	assert.equal(last({ pass: pass([21, 25], [20, 25], 0.04, 1, [-0.1, 0.3]) }), '25 runs contre 25 : pour confirmer l’écart de réussite (+4 points), il faudrait plus de 200 runs par config.');
	assert.match(last({})!, /^25 runs contre 25 : un écart de réussite de moins de \d+ points ne se verrait pas\.$/);
	// The sample already has the runs that power asks for: the figure would contradict itself.
	assert.match(last({ pass: pass([22, 25], [20, 25], 0.08, 0.1, [-0.1, 0.3], 20) })!, /moins de \d+ points/);
	// The two rates are equal and the stratified difference is not: power has no figure for it.
	assert.match(last({ pass: pass([20, 25], [20, 25], 0.05, 1, [-0.1, 0.3]) })!, /moins de \d+ points/);
	assert.equal(last({ pass: pass([1, 1], [1, 1], 0, 1, [0, 0]) }), '1 run contre 1 : trop peu de runs pour voir un écart de réussite.');
});

test('smallestEffect: smaller with more runs, and only in a direction that exists', () => {
	assert.ok(smallestEffect(0.5, 25, 25)! > smallestEffect(0.5, 100, 100)!);
	// From 100 %, the pass rate can only drop.
	assert.ok(Math.abs(smallestEffect(1, 10, 10)! - 0.344) < 0.01);
	assert.ok(Math.abs(smallestEffect(1, 10, 10)! - smallestEffect(0, 10, 10)!) < 1e-9);
	assert.equal(smallestEffect(1, 1, 1), undefined);
});
