import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Step } from '../session-explorer/behavior.ts';
import { diffFiles, rulesOf, verdictsOf } from './expectations.ts';

const task = { repo: '/Users/me/web', base: 'main', timeoutSec: 60, acceptance: { command: 'true', timeoutSec: 60 } };
const parse = (raw: Record<string, unknown>[]) => raw;

test('diffFiles lists the paths after the change, once each', () => {
	const patch = ['diff --git a/src/a.ts b/src/a.ts', 'index 1..2', '--- a/src/a.ts', '+++ b/src/a.ts', 'diff --git a/old.ts b/new.ts', 'diff --git "a/sp ace.ts" "b/sp ace.ts"', 'diff --git a/src/a.ts b/src/a.ts'].join('\n');
	assert.deepEqual(diffFiles(patch), ['src/a.ts', 'new.ts', 'sp ace.ts']);
	assert.deepEqual(diffFiles(''), []);
});

test('rulesOf: config file, then spec, then config; a file rule with projects needs the project of the repository', () => {
	const spec = {
		task,
		fileExpectations: parse([{ name: 'web only', skill: 'pnpm', projects: '-web$' }, { name: 'api only', skill: 'x', projects: '-api$' }, { name: 'shared', count: 'testRuns', min: 1 }]),
		expectations: parse([{ name: 'shared', count: 'testRuns', min: 2 }])
	};
	const rules = rulesOf(spec, { expectations: parse([{ name: 'web only', off: true }]) });
	assert.deepEqual(rules.map((rule) => [rule.name, rule.origin]), [['shared', 'spec']]);
	assert.deepEqual(rulesOf(spec, {}).map((rule) => rule.name), ['web only', 'shared']);
});

test('verdictsOf reads the metrics, the steps and the diff, and keeps the origin of each rule', () => {
	const step = (...classes: Step['classes']): Step => ({ tool: 'Bash', primary: classes[0], classes });
	const rules = rulesOf({ task, expectations: parse([{ name: 'ran tests', count: 'testRuns', min: 1 }, { name: 'tested last', after: 'test', last: 'edit' }, { name: 'no lock', edits: { never: ['**/pnpm-lock.yaml'] } }]) }, {});
	const verdicts = verdictsOf(rules, { trajectory: { steps: [step('edit'), step('test')], skills: {}, brain: [] }, metrics: { testRuns: 1, skills: { x: 1 } }, patch: 'diff --git a/web/pnpm-lock.yaml b/web/pnpm-lock.yaml' });
	assert.deepEqual(verdicts, {
		'ran tests': { pass: true, reason: 'pass, testRuns 1 (min 1)', origin: 'spec' },
		'tested last': { pass: true, reason: 'pass, last edit at step 1 of 2, last test at step 2', origin: 'spec' },
		'no lock': { pass: false, reason: 'fail, edited web/pnpm-lock.yaml', origin: 'spec' }
	});
	assert.equal(verdictsOf([], { trajectory: { steps: [], skills: {}, brain: [] }, metrics: {}, patch: '' }), undefined);
	// A session that hides commands.
	assert.equal(verdictsOf(rules, { trajectory: { steps: [step('edit'), step('test')], skills: {}, brain: [] }, metrics: { testRuns: 1 }, patch: '', unknown: ['commands'] })!['tested last'].pass, null);
});

test('verdictsOf: a rule that does not apply to the run gives no verdict', () => {
	const rules = rulesOf({ task, expectations: parse([{ name: 'tested last', after: 'test', last: 'edit' }, { name: 'docs', brain: 'before' }]) }, {});
	assert.deepEqual(verdictsOf(rules, { trajectory: { steps: [], skills: {}, brain: [] }, metrics: {}, patch: '' }), {});
});
