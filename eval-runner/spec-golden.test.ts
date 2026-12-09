// The exact JSON of a validated spec. The cache key hashes parts of it, so a change of a value or of the key order
// changes the cache keys: update the golden file only on purpose.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { validateSpec } from './spec.ts';

const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

test('a spec with every field validates to the golden JSON, same values and same key order', () => {
	const spec = validateSpec(JSON.parse(readFileSync(fixture('rich-spec.json'), 'utf8')), '/srv/eval-spec');
	const actual = `${JSON.stringify(spec, null, 2)}\n`;
	if (process.env.UPDATE_GOLDEN) writeFileSync(fixture('rich-spec.golden.json'), actual);
	assert.equal(actual, readFileSync(fixture('rich-spec.golden.json'), 'utf8'));
});
