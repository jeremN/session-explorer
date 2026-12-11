import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { fileLines } from './lines.ts';

const fileOf = (text: string) => {
	const file = join(mkdtempSync(join(tmpdir(), 'lines-')), 'a.jsonl');
	writeFileSync(file, text);
	return file;
};

test('gives each line of a file, with the last line that has no newline', () => {
	assert.deepEqual([...fileLines(fileOf('{"a":1}\n\n{"b":2}\n{"c":'))], ['{"a":1}', '', '{"b":2}', '{"c":']);
});

test('keeps a character of several bytes whole when a chunk cuts it', () => {
	const text = '{"t":"été 😀"}\n{"t":"ü"}\n';
	for (const size of [1, 2, 3, 5, 7]) assert.deepEqual([...fileLines(fileOf(text), size)], ['{"t":"été 😀"}', '{"t":"ü"}', ''], `chunk ${size}`);
});

test('gives the same lines as a split of the whole text', () => {
	const text = 'a\r\nb\n\nc';
	assert.deepEqual([...fileLines(fileOf(text), 2)], text.split('\n'));
});

test('gives one empty line for an empty file, as a split does', () => {
	assert.deepEqual([...fileLines(fileOf(''))], ['']);
});
