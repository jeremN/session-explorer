import assert from 'node:assert/strict';
import { test } from 'node:test';

import { z } from 'zod';

import { parseOrThrow } from './zod.ts';

test('parseOrThrow: the data, or the path and message of the first issue', () => {
	const schema = z.array(z.strictObject({ name: z.string({ error: 'must be a string' }) }, { error: 'not a field' }));
	assert.deepEqual(parseOrThrow(schema, [{ name: 'a' }], 'list'), [{ name: 'a' }]);
	assert.throws(() => parseOrThrow(schema, [{ name: 'a' }, { name: 1 }], 'list'), { message: 'list[1].name: must be a string' });
	assert.throws(() => parseOrThrow(schema, [{ name: 'a', other: 1 }], 'list'), { message: 'list[0].other: not a field' });
});
