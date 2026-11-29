import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { test } from 'node:test';

import { SpecError } from './spec.ts';
import { expandVars, specVars } from './vars.ts';

test('expands a name in every string, nested in objects and arrays', () => {
	assert.deepEqual(expandVars({ a: '${REPO}/x', b: ['${REPO}'], c: { d: 1 } }, { REPO: '/r' }, 'spec.json'), { a: '/r/x', b: ['/r'], c: { d: 1 } });
});

test('an unknown name is an error that names it and the file', () => {
	assert.throws(() => expandVars({ a: '${MISSING}' }, {}, 'spec.json'), (error: unknown) => error instanceof SpecError && /spec\.json: \$\{MISSING\} has no value/.test(error.message));
});

test('leaves lowercase placeholders and runtime EVAL_ names', () => {
	const text = '${host}:${port} ${EVAL_SPEC_DIR} $HOME';
	assert.equal(expandVars(text, {}, 'spec.json'), text);
});

test('expands EVAL_RUNNER', () => {
	assert.match(specVars({}, {}).EVAL_RUNNER, /\/eval-runner$/);
	assert.match(expandVars('${EVAL_RUNNER}/graders', specVars({}, {}), 'spec.json') as string, /\/eval-runner\/graders$/);
});

test('does not expand a value twice', () => {
	assert.equal(expandVars('${A}', { A: '${B}', B: 'x' }, 'spec.json'), '${B}');
});

test('config wins over env, and a leading ~ expands', () => {
	const values = specVars({ vars: { REPO: '~/code', X: 'a~b' } }, { REPO: '/env', ONLY_ENV: 'e' });
	assert.equal(values.REPO, `${homedir()}/code`);
	assert.equal(values.X, 'a~b');
	assert.equal(values.ONLY_ENV, 'e');
});
