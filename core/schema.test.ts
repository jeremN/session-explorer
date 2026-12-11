import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { CALIBRATION, CAMPAIGN, CAMPAIGNS, EVAL, HARNESS, harnessHead, LABEL_QUEUE, LABELS } from './schema.ts';

test('harnessHead: the four first fields of a harness/v1 file, in order', () => {
	assert.deepEqual(Object.entries(harnessHead('session-explorer', '2026-01-01T00:00:00.000Z', 30)), [
		['schema', 'harness/v1'],
		['tool', 'session-explorer'],
		['generatedAt', '2026-01-01T00:00:00.000Z'],
		['days', 30]
	]);
});

test('the golden harness/v1 sample keeps its version', () => {
	const golden = JSON.parse(readFileSync(new URL('../readers/fixtures/golden.json', import.meta.url), 'utf8'));
	assert.match(JSON.stringify(golden), new RegExp(`"schema":"${HARNESS}"`));
});

// A version string written by hand in a producer can drift from the one that the readers check.
test('only core/schema.ts writes a version string', () => {
	const root = new URL('..', import.meta.url);
	const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.ts', '*.mjs'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
	const sources = files.filter((file) => !file.endsWith('.test.ts') && file !== 'core/schema.ts');
	const found = sources.flatMap((file) => {
		let source: string;
		try {
			source = readFileSync(new URL(file, root), 'utf8');
		} catch {
			return [];
		}
		return [HARNESS, EVAL, CAMPAIGN, CAMPAIGNS, CALIBRATION, LABELS, LABEL_QUEUE].filter((version) => source.includes(`'${version}'`)).map((version) => `${file}: ${version}`);
	});
	assert.deepEqual(found, []);
});
