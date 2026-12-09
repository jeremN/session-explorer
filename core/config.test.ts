import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { readConfig } from './config.ts';

const dir = mkdtempSync(join(tmpdir(), 'config-test-'));
const saved = process.env.SESSION_EXPLORER_CONFIG;
after(() => {
	rmSync(dir, { recursive: true, force: true });
	if (saved === undefined) delete process.env.SESSION_EXPLORER_CONFIG;
	else process.env.SESSION_EXPLORER_CONFIG = saved;
});
const read = (content: unknown) => {
	const path = join(dir, 'config.json');
	writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
	process.env.SESSION_EXPLORER_CONFIG = path;
	return readConfig();
};

test('readConfig: a missing file gives the defaults', () => {
	process.env.SESSION_EXPLORER_CONFIG = join(dir, 'missing.json');
	assert.deepEqual(readConfig(), {});
});

test('readConfig: a valid file keeps its values, and agents, prices and expectations as written', () => {
	const config = {
		projects: '^web',
		brain: { paths: ['/brain/'], collections: ['brain'] },
		memory: { collections: ['notes'] },
		commands: { test: ['^make check\\b'] },
		suites: ['~/evals'],
		vars: { REPO: '~/code/repo' },
		agents: ['claude'],
		prices: { 'some-model': { input: 1, output: 2 } },
		expectations: [{ name: 'a', brain: 'before' }],
		heartbeat: { projects: ['/code/repo'] }
	};
	assert.deepEqual(read(config), config);
});

test('readConfig: an invalid file names the field and the file', () => {
	const error = (content: unknown, message: string) => assert.throws(() => read(content), { message: `${message} (${join(dir, 'config.json')})` });
	error({ projet: 'x' }, 'config.projet: unknown field');
	error({ projects: '(' }, 'config.projects: ( is not a valid regular expression');
	error({ brain: { paths: ['('] } }, 'config.brain.paths[0]: ( is not a valid regular expression');
	error({ brain: { path: [] } }, 'config.brain.path: unknown field');
	error({ vars: { REPO: 1 } }, 'config.vars.REPO: required string');
	error({ suites: 'evals' }, 'config.suites: required array of folder paths');
	error([], 'config: required object');
	assert.throws(() => read('{'), { message: `${join(dir, 'config.json')}: not valid JSON` });
});
