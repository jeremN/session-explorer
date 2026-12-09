import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { test } from 'node:test';

import { SpecError } from './spec-error.ts';
import { expandVars, specVars, usedVars } from './vars.ts';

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
	assert.match(specVars({}).EVAL_RUNNER, /\/eval-runner$/);
	assert.match(expandVars('${EVAL_RUNNER}/graders', specVars({}), 'spec.json') as string, /\/eval-runner\/graders$/);
});

test('does not expand a value twice', () => {
	assert.equal(expandVars('${A}', { A: '${B}', B: 'x' }, 'spec.json'), '${B}');
});

test('the values come from the config only, and a leading ~ expands', () => {
	const values = specVars({ vars: { REPO: '~/code', X: 'a~b' } });
	assert.equal(values.REPO, `${homedir()}/code`);
	assert.equal(values.X, 'a~b');
});

test('a name of the environment stays as shell text, and is not replaced at load time', () => {
	const text = 'cd "${PWD}/pkg" && echo ${NODE_ENV}';
	assert.equal(expandVars(text, {}, 'spec.json', { PWD: '/runner', NODE_ENV: 'production' }), text);
});

test('$${NAME} writes a literal ${NAME}', () => {
	assert.equal(expandVars('Log $${NODE_ENV} in ${REPO}', { REPO: '/r' }, 'spec.json', {}), 'Log ${NODE_ENV} in /r');
});

test('a value of vars that is not a string is a spec error that names it', () => {
	assert.throws(() => specVars({ vars: { PORT: 5432 } as unknown as Record<string, string> }), (error: unknown) => error instanceof SpecError && /vars\.PORT/.test(error.message));
});

test('usedVars keeps the names that the text uses, without a literal one and EVAL_RUNNER', () => {
	assert.deepEqual(usedVars('${REPO} $${X} ${HOME} ${EVAL_RUNNER}', { REPO: '/r', X: 'x', OTHER: 'o', EVAL_RUNNER: '/e' }), { REPO: '/r' });
});
