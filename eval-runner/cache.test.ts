import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { cacheKey, readCache, writeCache } from './cache.ts';
import type { Spec } from './spec.ts';
import type { RunRecord } from './stats.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-cache-'));
after(() => rmSync(root, { recursive: true, force: true }));

const task: Spec['task'] = { repo: '/r', base: 'HEAD', prompt: 'Fix it.', timeoutSec: 900, acceptance: { command: 'npm test', timeoutSec: 300 } };
const key = (overrides: { task?: Partial<Spec['task']>; config?: Record<string, unknown>; baseSha?: string; cli?: string; specDir?: string } = {}) =>
	cacheKey({ task: { ...task, ...overrides.task }, baseSha: overrides.baseSha ?? 'abc', config: { name: 'a', model: 'sonnet', ...overrides.config }, cliVersion: overrides.cli ?? '2.1.325', specDir: overrides.specDir ?? '/specs' });

test('the key ignores the config name and the repo path, and changes with what the agent gets', () => {
	const same = key();
	assert.match(same, /^[0-9a-f]{64}$/);
	assert.equal(key({ config: { name: 'other' } }), same);
	assert.equal(key({ task: { repo: '/elsewhere', base: 'main' } }), same);
	assert.notEqual(key({ baseSha: 'def' }), same);
	assert.notEqual(key({ task: { prompt: 'Fix it now.' } }), same);
	assert.notEqual(key({ task: { acceptance: { command: 'npm run check', timeoutSec: 300 } } }), same);
	assert.notEqual(key({ task: { hiddenTests: { commit: 'x', paths: ['a.test.ts'] } } }), same);
	assert.notEqual(key({ task: { setup: { command: 'npm ci', timeoutSec: 600 } } }), same);
	assert.equal(key({ task: { category: 'fast' } }), same);
	assert.equal(key({ config: { expectations: [{ name: 'ran tests', kind: 'count', metric: 'testRuns', min: 1 }] } }), same);
	assert.notEqual(key({ config: { model: 'opus' } }), same);
	assert.notEqual(key({ config: { claudeMd: { text: 'Be terse.' } } }), same);
	assert.notEqual(key({ cli: '2.1.326' }), same);
	// The acceptance command finds its scripts through EVAL_SPEC_DIR.
	assert.notEqual(key({ specDir: '/other' }), same);
});

test('a referenced file counts by its content, not by its path', () => {
	const dir = join(root, 'files');
	mkdirSync(join(dir, 'skill', 'refs'), { recursive: true });
	writeFileSync(join(dir, 'a.md'), 'Be terse.\n');
	writeFileSync(join(dir, 'b.md'), 'Be terse.\n');
	writeFileSync(join(dir, 'skill', 'SKILL.md'), '# skill\n');
	writeFileSync(join(dir, 'skill', 'refs', 'x.md'), 'one\n');
	const byFile = key({ config: { claudeMd: { file: join(dir, 'a.md') }, skills: [join(dir, 'skill')] } });
	assert.equal(key({ config: { claudeMd: { file: join(dir, 'b.md') }, skills: [join(dir, 'skill')] } }), byFile);
	writeFileSync(join(dir, 'skill', 'refs', 'x.md'), 'two\n');
	assert.notEqual(key({ config: { claudeMd: { file: join(dir, 'a.md') }, skills: [join(dir, 'skill')] } }), byFile);
	writeFileSync(join(dir, 'a.md'), 'Be brief.\n');
	assert.notEqual(key({ config: { claudeMd: { file: join(dir, 'a.md') }, skills: [join(dir, 'skill')] } }), byFile);
	writeFileSync(join(dir, 'c.md'), 'Lite.\n');
	writeFileSync(join(dir, 'd.md'), 'Lite.\n');
	const byFiles = key({ config: { files: { 'AGENTS.md': { file: join(dir, 'c.md') } } } });
	assert.equal(key({ config: { files: { 'AGENTS.md': { file: join(dir, 'd.md') } } } }), byFiles);
	writeFileSync(join(dir, 'c.md'), 'Lighter.\n');
	assert.notEqual(key({ config: { files: { 'AGENTS.md': { file: join(dir, 'c.md') } } } }), byFiles);
});

test('edits count by the text they produce, not by their rules', () => {
	const byEdits = (edits: unknown[], edited: { path: string; after: string }[]) => cacheKey({ task, baseSha: 'abc', config: { name: 'a', model: 'sonnet', edits }, cliVersion: '2.1.325', specDir: '/specs', edited });
	const replace = [{ file: 'AGENTS.md', replace: '^Frequent.*$', flags: 'm', with: 'Verify.' }];
	const other = [{ file: 'AGENTS.md', replace: 'Frequent commands: [^\\n]*', with: 'Verify.' }];
	const same = byEdits(replace, [{ path: 'AGENTS.md', after: 'Verify.\n' }]);
	assert.equal(byEdits(other, [{ path: 'AGENTS.md', after: 'Verify.\n' }]), same);
	// The same rule on another base text: same base SHA, a new produced text, a new key.
	assert.notEqual(byEdits(replace, [{ path: 'AGENTS.md', after: 'Verify.\nMore.\n' }]), same);
	assert.notEqual(byEdits(replace, [{ path: 'docs/AGENTS.md', after: 'Verify.\n' }]), same);
	assert.notEqual(same, key());
	// The order of the files does not count.
	const two = (first: string, second: string) => byEdits(replace, [first, second].map((path) => ({ path, after: path })));
	assert.equal(two('A.md', 'B.md'), two('B.md', 'A.md'));
});

test('readCache returns the finished runs of a key, newest last; error and skipped runs are not kept', () => {
	const cache = join(root, 'cache');
	const run = (id: string, status: RunRecord['status']): RunRecord => ({ id, config: 'a', status });
	writeCache(cache, 'k1', 'e1', [run('a-1', 'ok'), run('a-2', 'error'), run('a-3', 'skipped'), run('a-4', 'timeout')]);
	writeCache(cache, 'k1', 'e2', [run('a-1', 'budget')]);
	assert.deepEqual(
		readCache(cache, 'k1').map((entry) => [entry.evalId, entry.record.id, entry.record.status]),
		[['e1', 'a-1', 'ok'], ['e1', 'a-4', 'timeout'], ['e2', 'a-1', 'budget']]
	);
	assert.deepEqual(readCache(cache, 'missing'), []);
});

test('a summary or a description does not change the cache key', () => {
	assert.equal(key({ task: { summary: 'Add a formatter.' }, config: { description: 'Claude Code as installed.' } }), key());
});

test('golden: a spec without the newer fields keeps its key', () => {
	assert.equal(key(), '8468b5d0c63cf7294618694d7f203ce8b74135dd1d2d6a6646f656d28d72e0f0');
});

test('task.container changes the key, with its fields and the id of its image', () => {
	const container = { image: 'app:1', memory: '4g', cpus: 2, env: {} };
	const byImage = (fields: object, imageId: string) => cacheKey({ task: { ...task, container: { ...container, ...fields } }, baseSha: 'abc', config: { name: 'a', model: 'sonnet' }, cliVersion: '2.1.325', specDir: '/specs', imageId });
	const keys = [key(), byImage({}, 'sha256:1'), byImage({}, 'sha256:2'), byImage({ memory: '8g' }, 'sha256:1'), byImage({ env: { CI: 'true' } }, 'sha256:1'), byImage({ setup: { command: 'x', timeoutSec: 600 } }, 'sha256:1')];
	assert.equal(new Set(keys).size, keys.length);
	// Without task.container the image id is not part of the key.
	assert.equal(cacheKey({ task, baseSha: 'abc', config: { name: 'a', model: 'sonnet' }, cliVersion: '2.1.325', specDir: '/specs', imageId: 'sha256:1' }), key());
});
