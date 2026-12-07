import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { claudeToken } from './container.ts';
import { copyRegular, redactBytes, redactFiles, redactText } from './leak.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-leak-'));
after(() => rmSync(root, { recursive: true, force: true }));
const SECRET = 'fake-login-for-tests-0001';

test('redactBytes and redactText replace each copy of the secret, in binary content too', () => {
	const data = Buffer.concat([Buffer.from([0, 255]), Buffer.from(`a${SECRET}b${SECRET}`), Buffer.from([254])]);
	assert.deepEqual(redactBytes(data, SECRET), Buffer.concat([Buffer.from([0, 255]), Buffer.from('a[redacted]b[redacted]'), Buffer.from([254])]));
	assert.equal(redactBytes(Buffer.from('clean'), SECRET), undefined);
	assert.equal(redactText(`x ${SECRET} y`, SECRET), 'x [redacted] y');
});

test('redactFiles redacts a file or a folder and names the files that held the secret', () => {
	const folder = join(root, 'tree');
	mkdirSync(join(folder, 'sub'), { recursive: true });
	writeFileSync(join(folder, 'clean.txt'), 'nothing');
	writeFileSync(join(folder, 'sub', 'leak.jsonl'), `{"t":"${SECRET}"}`);
	assert.deepEqual(redactFiles(folder, SECRET), ['sub/leak.jsonl']);
	assert.equal(readFileSync(join(folder, 'sub', 'leak.jsonl'), 'utf8'), '{"t":"[redacted]"}');
	assert.deepEqual(redactFiles(join(folder, 'absent'), SECRET), []);
});

test('claudeToken reads the variable once and removes it from the environment', () => {
	const env: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: ` ${SECRET} ` };
	assert.equal(claudeToken(env), SECRET);
	assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in env, false);
	// The first value stays for the life of the process.
	assert.equal(claudeToken({ CLAUDE_CODE_OAUTH_TOKEN: 'other-value-of-20-chars-x' }), SECRET);
});

test('copyRegular and redactFiles never follow a link', () => {
	const outside = join(root, 'outside.txt');
	writeFileSync(outside, `host ${SECRET}`);
	const from = join(root, 'from');
	mkdirSync(join(from, 'sub'), { recursive: true });
	writeFileSync(join(from, 'sub', 'a.jsonl'), 'a');
	symlinkSync(outside, join(from, 'sub', 'link.jsonl'));
	symlinkSync(outside, join(from, 'top.jsonl'));
	assert.equal(copyRegular(join(from, 'top.jsonl'), join(root, 'top-copy.jsonl')), false);
	assert.equal(existsSync(join(root, 'top-copy.jsonl')), false);
	assert.equal(copyRegular(from, join(root, 'to')), true);
	assert.deepEqual(readdirSync(join(root, 'to', 'sub')), ['a.jsonl']);
	assert.deepEqual(redactFiles(from, SECRET), []);
	assert.equal(readFileSync(outside, 'utf8'), `host ${SECRET}`);
});
