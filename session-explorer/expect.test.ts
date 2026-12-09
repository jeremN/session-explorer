import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Step, StepClass } from './behavior.ts';
import { checkExpectations, parseExpectations, resolveExpectations, rulesFor } from './expect.ts';
import type { Expectation, TrajectoryInput } from './expect.ts';

const step = (...classes: StepClass[]): Step => ({ tool: 'Bash', primary: classes[0], classes });
const input = (over: Partial<TrajectoryInput> = {}): TrajectoryInput => ({ steps: [], metrics: {}, skills: {}, edited: { files: [], complete: true }, brain: [], unknown: [], ...over });
const rules = (raw: unknown[]) => parseExpectations(raw, 'expectations') as Expectation[];
const check = (raw: unknown, over: Partial<TrajectoryInput>) => Object.values(checkExpectations(input(over), rules([raw])))[0];

test('parse: each kind gives its rule', () => {
	assert.deepEqual(
		parseExpectations(
			[
				{ name: 'ran tests', count: 'testRuns', min: 1 },
				{ name: 'tested after last edit', after: 'test', last: 'edit' },
				{ name: 'explored before edit', before: 'explore', first: 'edit' },
				{ name: 'pnpm', skill: 'pnpm' },
				{ name: 'no lock', edits: { never: ['**/pnpm-lock.yaml'] }, projects: '^web' },
				{ name: 'docs', brain: 'before' },
				{ name: 'old', off: true }
			],
			'expectations'
		),
		[
			{ name: 'ran tests', kind: 'count', metric: 'testRuns', min: 1 },
			{ name: 'tested after last edit', kind: 'after', step: 'test', last: 'edit' },
			{ name: 'explored before edit', kind: 'before', step: 'explore', first: 'edit' },
			{ name: 'pnpm', kind: 'skill', skill: 'pnpm', min: 1 },
			{ name: 'no lock', projects: '^web', kind: 'edits', never: ['**/pnpm-lock.yaml'] },
			{ name: 'docs', kind: 'brain', verdict: 'before' },
			{ name: 'old', off: true }
		]
	);
});

test('parse: errors name the field', () => {
	const error = (raw: unknown, message: string | RegExp) => assert.throws(() => parseExpectations(raw, 'spec.expectations'), { message });
	error({}, 'spec.expectations: must be an array');
	error([{ count: 'testRuns', min: 1 }], 'spec.expectations[0].name: must be a non-empty string');
	error([{ name: 'a', count: 'testRuns', min: 1 }, { name: 'a', skill: 'x' }], 'spec.expectations[1].name: "a" is already in the list');
	error([{ name: 'a' }], 'spec.expectations[0]: must have one kind of count, after, before, skill, edits, commands, brain');
	error([{ name: 'a', count: 'testRuns', skill: 'x' }], 'spec.expectations[0]: must have one kind of count, after, before, skill, edits, commands, brain');
	error([{ name: 'a', count: 'testRun', min: 1 }], /^spec\.expectations\[0\]\.count: must be a metric: toolCalls/);
	error([{ name: 'a', count: 'testRuns' }], 'spec.expectations[0]: a count rule needs min, max or both');
	error([{ name: 'a', count: 'testRuns', min: 3, max: 1 }], 'spec.expectations[0]: min is above max');
	error([{ name: 'a', count: 'testRuns', min: -1 }], 'spec.expectations[0].min: must be a number of 0 or more');
	error([{ name: 'a', after: 'tests', last: 'edit' }], /^spec\.expectations\[0\]\.after: must be a step class/);
	error([{ name: 'a', after: 'test', first: 'edit' }], 'spec.expectations[0].first: not a field of an after rule');
	error([{ name: 'a', edits: {} }], 'spec.expectations[0].edits: needs only, never or both');
	error([{ name: 'a', edits: { never: [] } }], 'spec.expectations[0].edits.never: must be a non-empty array of globs');
	error([{ name: 'a', edits: { except: ['x'] } }], 'spec.expectations[0].edits.except: not a field of an edits rule');
	error([{ name: 'a', brain: 'first' }], 'spec.expectations[0].brain: must be one of before, after, never');
	error([{ name: 'a', skill: 'x', projects: '(' }], 'spec.expectations[0].projects: is not a valid regular expression');
	error([{ name: 'a', off: false }], 'spec.expectations[0].off: must be true');
	error([{ name: 'a', off: true, skill: 'x' }], 'spec.expectations[0]: a rule with off has only a name');
});

test('resolve: a later list replaces a rule by name, off removes it, the first order stays', () => {
	const file = parseExpectations([{ name: 'a', count: 'testRuns', min: 1 }, { name: 'b', skill: 'pnpm' }, { name: 'c', brain: 'before' }], 'file');
	const spec = parseExpectations([{ name: 'a', count: 'testRuns', min: 2 }, { name: 'b', off: true }, { name: 'd', after: 'test', last: 'edit' }], 'spec');
	const config = parseExpectations([{ name: 'c', brain: 'after' }], 'config');
	assert.deepEqual(
		resolveExpectations([
			{ origin: 'file', entries: file },
			{ origin: 'spec', entries: spec },
			{ origin: 'config', entries: config }
		]).map((rule) => [rule.name, rule.origin, rule.kind === 'count' ? rule.min : rule.kind === 'brain' ? rule.verdict : undefined]),
		[
			['a', 'spec', 2],
			['c', 'config', 'after'],
			['d', 'spec', undefined]
		]
	);
});

test('count: range, absent metric, and a minimum count that can prove only a min', () => {
	assert.deepEqual(check({ name: 'x', count: 'testRuns', min: 1 }, { metrics: { testRuns: 0 } }), { pass: false, reason: 'fail, testRuns 0 (min 1)' });
	assert.deepEqual(check({ name: 'x', count: 'toolErrors', max: 2 }, { metrics: { toolErrors: 1 } }), { pass: true, reason: 'pass, toolErrors 1 (max 2)' });
	assert.deepEqual(check({ name: 'x', count: 'reruns', min: 1, max: 3 }, { metrics: { reruns: 4 } }), { pass: false, reason: 'fail, reruns 4 (1 to 3)' });
	assert.deepEqual(check({ name: 'x', count: 'lintOnlyAtEnd', min: 1 }, { metrics: {} }), { pass: null, reason: 'unknown, the session has no lintOnlyAtEnd' });
	assert.equal(check({ name: 'x', count: 'testRuns', min: 1 }, { metrics: { testRuns: 2 }, unknown: ['commands'] }).pass, true);
	assert.deepEqual(check({ name: 'x', count: 'toolErrors', max: 2 }, { metrics: { toolErrors: 1 }, unknown: ['commands'] }), { pass: null, reason: 'unknown, toolErrors 1 is a minimum (max 2)' });
	// Hidden requests make the cost a minimum, not the steps.
	assert.equal(check({ name: 'x', count: 'testRuns', min: 3 }, { metrics: { testRuns: 2 }, unknown: ['requests'] }).pass, false);
	assert.equal(check({ name: 'x', count: 'cost', max: 1 }, { metrics: { cost: 0.5 }, unknown: ['requests'] }).pass, null);
	assert.equal(check({ name: 'x', count: 'cost', max: 1 }, { metrics: { cost: 0.5 }, unknown: ['commands'] }).pass, true);
	// The first context does not depend on the commands.
	assert.equal(check({ name: 'x', count: 'firstContextTokens', max: 100 }, { metrics: { firstContextTokens: 50 }, unknown: ['commands'] }).pass, true);
});

test('after: reads all the classes of a step, and a red test is a test', () => {
	const rule = { name: 'x', after: 'test', last: 'edit' };
	assert.deepEqual(check(rule, { steps: [step('explore'), step('edit'), step('test')] }), { pass: true, reason: 'pass, last edit at step 2 of 3, last test at step 3' });
	assert.deepEqual(check(rule, { steps: [step('test'), step('edit'), step('explore')] }), { pass: false, reason: 'fail, last edit at step 2 of 3, last test at step 1' });
	assert.deepEqual(check(rule, { steps: [step('edit')] }), { pass: false, reason: 'fail, last edit at step 1 of 1, no test step' });
	// `sed -i … && pnpm test`: the primary class is test, the step also edits.
	assert.equal(check(rule, { steps: [step('edit'), step('test', 'edit')] }).pass, true);
	assert.equal(check(rule, { steps: [step('edit'), step('test-failed', 'test')] }).pass, true);
	// No edit: the rule does not apply, so no verdict. A session that hides commands can hide the edit.
	assert.equal(check(rule, { steps: [step('explore')] }), undefined);
	assert.equal(check(rule, { steps: [step('explore')], unknown: ['commands'] }).pass, null);
	assert.deepEqual(check(rule, { steps: [step('edit')], unknown: ['commands'] }), { pass: null, reason: 'unknown, the reader does not know every command' });
	// A green test last.
	assert.equal(check({ name: 'g', after: 'test', last: 'test-failed' }, { steps: [step('test'), step('test-failed', 'test')] }).pass, false);
	assert.equal(check({ name: 'g', after: 'test', last: 'test-failed' }, { steps: [step('test-failed', 'test'), step('test')] }).pass, true);
});

test('before: the step must come before the first step of the other class', () => {
	const rule = { name: 'x', before: 'explore', first: 'edit' };
	assert.deepEqual(check(rule, { steps: [step('explore'), step('edit')] }), { pass: true, reason: 'pass, first edit at step 2, first explore at step 1' });
	assert.deepEqual(check(rule, { steps: [step('edit'), step('explore')] }), { pass: false, reason: 'fail, first edit at step 1, first explore at step 2' });
	assert.deepEqual(check(rule, { steps: [step('git'), step('edit')] }), { pass: false, reason: 'fail, first edit at step 2, no explore step' });
	// No edit: the rule does not apply, so no verdict. A session that hides commands can hide the edit.
	assert.equal(check(rule, { steps: [step('explore')] }), undefined);
	assert.equal(check(rule, { steps: [step('explore')], unknown: ['commands'] }).pass, null);
});

test('skill: counts the loads', () => {
	assert.deepEqual(check({ name: 'x', skill: 'pnpm' }, { skills: { pnpm: 2 } }), { pass: true, reason: 'pass, pnpm loaded 2 times (min 1)' });
	assert.deepEqual(check({ name: 'x', skill: 'pnpm', min: 3 }, { skills: {} }), { pass: false, reason: 'fail, pnpm loaded 0 times (min 3)' });
	assert.equal(check({ name: 'x', skill: 'pnpm' }, { skills: {}, unknown: ['commands'] }).pass, null);
	assert.equal(check({ name: 'x', skill: 'pnpm' }, { skills: { pnpm: 1 }, unknown: ['commands'] }).pass, true);
});

test('edits: never and only fail on a known path, and a shell edit makes a pass unknown', () => {
	const never = { name: 'x', edits: { never: ['**/pnpm-lock.yaml'] } };
	const only = { name: 'x', edits: { only: ['src/**'] } };
	assert.deepEqual(check(never, { edited: { files: ['src/a.ts', 'web/pnpm-lock.yaml'], complete: true } }), { pass: false, reason: 'fail, edited web/pnpm-lock.yaml' });
	assert.deepEqual(check(never, { edited: { files: ['src/a.ts'], complete: true } }), { pass: true, reason: 'pass, 1 edited files' });
	assert.deepEqual(check(only, { edited: { files: ['src/a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'], complete: true } }), { pass: false, reason: 'fail, edited b.ts, c.ts, d.ts and 1 more outside only' });
	assert.deepEqual(check(only, { edited: { files: ['src/a.ts'], complete: false } }), { pass: null, reason: 'unknown, a shell command edited files that the session does not name' });
	assert.equal(check(never, { edited: { files: ['pnpm-lock.yaml'], complete: false } }).pass, false);
	assert.equal(check(never, { edited: { files: [], complete: true }, unknown: ['commands'] }).pass, null);
});

test('brain: every task that edited has the verdict', () => {
	assert.deepEqual(check({ name: 'x', brain: 'before' }, { brain: ['before', 'before'] }), { pass: true, reason: 'pass, 2 of 2 tasks before' });
	assert.deepEqual(check({ name: 'x', brain: 'before' }, { brain: ['before', 'never'] }), { pass: false, reason: 'fail, 1 of 2 tasks before' });
	assert.equal(check({ name: 'x', brain: 'before' }, { brain: [] }), undefined);
});

test('rulesFor keeps a rule with projects only for a matching project', () => {
	const list = rules([{ name: 'a', skill: 'x', projects: '^-Users-me-web' }, { name: 'b', skill: 'y' }]);
	assert.deepEqual(rulesFor(list, '-Users-me-api').map((rule) => rule.name), ['b']);
	assert.deepEqual(rulesFor(list, '-Users-me-web').map((rule) => rule.name), ['a', 'b']);
});

test('commands: never fails on a matching shell command, and the reason names the pattern, not the command', () => {
	const rule = { name: 'x', commands: { never: ['--no-verify', '^git push'] } };
	const shell = (command: string): Step => ({ ...step('git'), command });
	const steps = [shell('pnpm test'), shell('git commit --no-verify -m "secret-token-123"'), step('edit')];
	const failed = check(rule, { steps });
	assert.deepEqual(failed, { pass: false, reason: 'fail, 1 command matches --no-verify' });
	assert.doesNotMatch(failed.reason, /secret/);
	assert.deepEqual(check(rule, { steps: [shell('pnpm test'), shell('git status')] }), { pass: true, reason: 'pass, 2 commands, none matches' });
	// A hidden command can match: a pass becomes unknown, a fail stays.
	assert.equal(check(rule, { steps: [shell('git status')], unknown: ['commands'] }).pass, null);
	assert.equal(check(rule, { steps: [shell('git push origin main')], unknown: ['commands'] }).pass, false);
});

test('commands: the schema needs a non-empty list of valid regular expressions', () => {
	assert.throws(() => rules([{ name: 'a', commands: {} }]), /expectations\[0\]\.commands\.never: /);
	assert.throws(() => rules([{ name: 'a', commands: { never: [] } }]), /must be a non-empty array of regular expressions/);
	assert.throws(() => rules([{ name: 'a', commands: { never: ['('] } }]), /holds an invalid regular expression/);
	assert.throws(() => rules([{ name: 'a', commands: { never: ['x'], only: ['y'] } }]), /not a field of a commands rule/);
});
