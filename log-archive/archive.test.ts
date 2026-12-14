import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';

import { archiveFiles, LABEL, plist, readManifest, SNAPSHOTS_KEPT, snapshotOpencode } from './archive.ts';
import type { Source } from './archive.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-15T12:00:00Z');

// A file with an invented content and a change time `days` before NOW.
function file(path: string, content: string, days: number) {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, content);
	const at = new Date(NOW - days * DAY);
	utimesSync(path, at, at);
}

const mode = (path: string) => statSync(path).mode & 0o777;

test('archiveFiles: a stable file is copied once, a recent file waits, a changed file is copied again, nothing is removed', async () => {
	const home = mkdtempSync(join(tmpdir(), 'archive-'));
	const root = join(home, 'projects');
	const dest = join(home, 'archive');
	file(join(root, 'p1', 'a.jsonl'), '{"n":1}\n', 5);
	file(join(root, 'p1', 'sub', 'b.jsonl'), '{"n":2}\n', 3);
	file(join(root, 'p2', 'c.jsonl'), '{"n":3}\n', 0.5);
	file(join(root, 'p2', 'notes.md'), 'not a session', 9);
	const list: Source[] = [{ agent: 'claude', root, keep: (name) => name.endsWith('.jsonl') }];

	const first = await archiveFiles(dest, list, NOW, 2);
	assert.deepEqual({ ...first.claude, bytesIn: 0, bytesOut: 0 }, { archived: 2, unchanged: 0, recent: 1, bytesIn: 0, bytesOut: 0 });
	assert.equal(zstdDecompressSync(readFileSync(join(dest, 'claude', 'p1', 'a.jsonl.zst'))).toString(), '{"n":1}\n');
	assert.ok(existsSync(join(dest, 'claude', 'p1', 'sub', 'b.jsonl.zst')));
	assert.ok(!existsSync(join(dest, 'claude', 'p2')));
	assert.equal(mode(dest), 0o700);
	assert.equal(mode(join(dest, 'claude', 'p1')), 0o700);
	assert.equal(mode(join(dest, 'claude', 'p1', 'a.jsonl.zst')), 0o600);
	assert.equal(mode(join(dest, 'manifest.json')), 0o600);

	// Second run: nothing changed. Then a file grows.
	assert.equal((await archiveFiles(dest, list, NOW, 2)).claude.unchanged, 2);
	file(join(root, 'p1', 'a.jsonl'), '{"n":1}\n{"n":4}\n', 4);
	const third = await archiveFiles(dest, list, NOW, 2);
	assert.equal(third.claude.archived, 1);
	assert.equal(zstdDecompressSync(readFileSync(join(dest, 'claude', 'p1', 'a.jsonl.zst'))).toString(), '{"n":1}\n{"n":4}\n');

	// A source file that the agent deletes stays in the archive.
	rmSync(join(root, 'p1', 'sub', 'b.jsonl'));
	await archiveFiles(dest, list, NOW, 2);
	assert.ok(existsSync(join(dest, 'claude', 'p1', 'sub', 'b.jsonl.zst')));
	assert.deepEqual(Object.keys(readManifest(dest).files).sort(), ['claude/p1/a.jsonl', 'claude/p1/sub/b.jsonl']);
});

test('archiveFiles: a missing source folder gives no file; a broken manifest is an error that names the field', async () => {
	const home = mkdtempSync(join(tmpdir(), 'archive-'));
	const dest = join(home, 'archive');
	const counts = await archiveFiles(dest, [{ agent: 'grok', root: join(home, 'none'), keep: () => true }], NOW, 2);
	assert.equal(counts.grok.archived, 0);
	writeFileSync(join(dest, 'manifest.json'), JSON.stringify({ schema: 'log-archive/manifest/v1', files: { x: { size: 'big', mtimeMs: 1 } } }));
	assert.throws(() => readManifest(dest), /manifest\.json\.files\.x\.size/);
});

const sqlite = spawnSync('sqlite3', ['-version']).status === 0;

test('snapshotOpencode: one snapshot a week, the 8 newest stay', { skip: !sqlite && 'no sqlite3' }, async () => {
	const home = mkdtempSync(join(tmpdir(), 'archive-'));
	const dest = join(home, 'archive');
	const database = join(home, 'opencode.db');
	execFileSync('sqlite3', [database, 'create table t(x); insert into t values (1);']);
	assert.equal(await snapshotOpencode(dest, join(home, 'none.db'), NOW), 'no database');

	const folder = join(dest, 'opencode');
	mkdirSync(folder, { recursive: true });
	for (let week = 1; week <= SNAPSHOTS_KEPT; week++) {
		file(join(folder, `opencode-2026-01-0${week}.db.zst`), 'old', 60 - week);
	}
	const made = await snapshotOpencode(dest, database, NOW);
	assert.equal(typeof made, 'object');
	const names = readdirSync(folder).sort();
	assert.equal(names.length, SNAPSHOTS_KEPT);
	assert.ok(!names.includes('opencode-2026-01-01.db.zst'));
	assert.ok(names.includes('opencode-2026-06-15.db.zst'));
	assert.equal(mode(join(folder, 'opencode-2026-06-15.db.zst')), 0o600);
	assert.equal(await snapshotOpencode(dest, database, NOW + DAY), 'a snapshot of this week exists');
});

test('plist: the job runs this node and this script at 03:30, and escapes the paths', () => {
	const text = plist('/opt/node & co/bin/node', '/repo/log-archive/archive.ts', '/Users/someone');
	assert.match(text, new RegExp(`<string>${LABEL}</string>`));
	assert.match(text, /<string>\/opt\/node &amp; co\/bin\/node<\/string><string>\/repo\/log-archive\/archive\.ts<\/string>/);
	assert.match(text, /<key>Hour<\/key><integer>3<\/integer><key>Minute<\/key><integer>30<\/integer>/);
	assert.match(text, /\/Users\/someone\/Library\/Logs\/agent-logs-archive\.log/);
});
