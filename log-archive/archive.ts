// Log archive: keeps a compressed copy of the session files of each agent, so that a session outlives the retention of
// its agent. Usage: node archive.ts [--dest <dir>] [--min-age-days 2] [--print-plist]
//
// - Claude, Codex and Grok: each session file that did not change for `--min-age-days` days is copied to
//   `<dest>/<agent>/<relative path>.zst`. A file that changes later is copied again. The manifest holds the size and the
//   change time of each copy.
// - opencode keeps its sessions in one SQLite database. Once a week, `sqlite3 .backup` takes a snapshot of it, and the
//   archive keeps the 8 newest snapshots. The removal of an older snapshot is the only removal of the archive.
// - The archive never reads a session: it streams the bytes through zstd. It never changes a source file.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { createZstdCompress } from 'node:zlib';
import { z } from 'zod';

import { ARCHIVE_MANIFEST } from '../core/schema.ts';
import { parseOrThrow } from '../core/zod.ts';
import { claudeProjects } from '../readers/claude.ts';
import { codexSessions } from '../readers/codex.ts';
import { grokSessions } from '../readers/grok.ts';
import { opencodeDatabase } from '../readers/opencode.ts';

const DAY = 24 * 60 * 60 * 1000;
export const SNAPSHOTS_KEPT = 8;
export const LABEL = 'com.session-explorer.archive-logs';

// One folder of session files of an agent. `keep`: the files to copy, by name.
export type Source = { agent: string; root: string; keep: (name: string) => boolean };

// The session folders of each agent. A folder that does not exist gives no file.
export function sources(): Source[] {
	const jsonl = (name: string) => name.endsWith('.jsonl');
	const codexRoot = dirname(codexSessions());
	return [
		{ agent: 'claude', root: claudeProjects(), keep: jsonl },
		{ agent: 'codex', root: codexSessions(), keep: jsonl },
		{ agent: 'codex-archived', root: join(codexRoot, 'archived_sessions'), keep: jsonl },
		// A Grok session is a folder of several files. A lock file is the state of a live process, not a record.
		{ agent: 'grok', root: grokSessions(), keep: (name) => !name.endsWith('.lock') && name !== '.DS_Store' }
	];
}

const entrySchema = z.strictObject({ size: z.number({ error: 'a number of bytes' }), mtimeMs: z.number({ error: 'a time in ms' }) });
const manifestSchema = z.strictObject({
	schema: z.literal(ARCHIVE_MANIFEST, { error: `required "${ARCHIVE_MANIFEST}"` }),
	files: z.record(z.string(), entrySchema)
});
export type Manifest = z.infer<typeof manifestSchema>;

export function readManifest(dest: string): Manifest {
	const path = join(dest, 'manifest.json');
	if (!existsSync(path)) return { schema: ARCHIVE_MANIFEST, files: {} };
	return parseOrThrow(manifestSchema, JSON.parse(readFileSync(path, 'utf8')), 'manifest.json');
}

// A write to a temporary file, then a rename: a crash cannot leave half a file under the final name.
function writeManifest(dest: string, manifest: Manifest) {
	const path = join(dest, 'manifest.json');
	writeFileSync(`${path}.tmp`, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

// The files under a folder, with their stats. A link is not followed.
function* walk(root: string, keep: (name: string) => boolean): Generator<[string, Stats]> {
	if (!existsSync(root)) return;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) yield* walk(path, keep);
		else if (entry.isFile() && keep(entry.name)) yield [path, statSync(path)];
	}
}

async function compress(from: string, to: string) {
	mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
	const temp = `${to}.tmp-${process.pid}`;
	try {
		await pipeline(createReadStream(from), createZstdCompress(), createWriteStream(temp, { mode: 0o600 }));
		renameSync(temp, to);
	} finally {
		rmSync(temp, { force: true });
	}
	return statSync(to).size;
}

export type Count = { archived: number; unchanged: number; recent: number; bytesIn: number; bytesOut: number };
const zero = (): Count => ({ archived: 0, unchanged: 0, recent: 0, bytesIn: 0, bytesOut: 0 });

// Copies the session files that changed since the last run. `now` and `minAgeDays` decide when a file is stable.
export async function archiveFiles(dest: string, list: Source[], now: number, minAgeDays: number): Promise<Record<string, Count>> {
	mkdirSync(dest, { recursive: true, mode: 0o700 });
	const manifest = readManifest(dest);
	const counts: Record<string, Count> = {};
	for (const source of list) {
		const count = (counts[source.agent] = zero());
		for (const [path, stat] of walk(source.root, source.keep)) {
			if (now - stat.mtimeMs < minAgeDays * DAY) {
				count.recent++;
				continue;
			}
			const key = `${source.agent}/${relative(source.root, path)}`;
			const known = manifest.files[key];
			if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
				count.unchanged++;
				continue;
			}
			count.bytesOut += await compress(path, join(dest, `${key}.zst`));
			count.bytesIn += stat.size;
			count.archived++;
			manifest.files[key] = { size: stat.size, mtimeMs: stat.mtimeMs };
			// A save per file: an interrupted run keeps what it did.
			writeManifest(dest, manifest);
		}
	}
	return counts;
}

const SNAPSHOT = /^opencode-(\d{4}-\d{2}-\d{2})\.db\.zst$/;

// A snapshot of the opencode database once a week. `sqlite3 .backup` copies a consistent state, even while opencode
// writes. The 8 newest snapshots stay; an older one is removed. Returns the size of the new snapshot, or a reason.
export async function snapshotOpencode(dest: string, database: string, now: number): Promise<{ bytesIn: number; bytesOut: number } | string> {
	if (!existsSync(database)) return 'no database';
	const folder = join(dest, 'opencode');
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const snapshots = () => readdirSync(folder).filter((name) => SNAPSHOT.test(name)).sort();
	const last = snapshots().at(-1);
	if (last && now - statSync(join(folder, last)).mtimeMs < 7 * DAY) return 'a snapshot of this week exists';
	const temp = join(folder, `.backup-${process.pid}.db`);
	try {
		execFileSync('sqlite3', [database, `.backup '${temp.replaceAll("'", "''")}'`], { stdio: ['ignore', 'ignore', 'pipe'] });
		const name = `opencode-${new Date(now).toISOString().slice(0, 10)}.db.zst`;
		const bytesIn = statSync(temp).size;
		const bytesOut = await compress(temp, join(folder, name));
		for (const old of snapshots().slice(0, -SNAPSHOTS_KEPT)) rmSync(join(folder, old));
		return { bytesIn, bytesOut };
	} finally {
		rmSync(temp, { force: true });
	}
}

// The launchd job: this file, with this node, every day at 03:30. The log goes to ~/Library/Logs.
export function plist(node: string, script: string, home: string): string {
	const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array><string>${xml(node)}</string><string>${xml(script)}</string></array>
	<key>StartCalendarInterval</key>
	<dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>30</integer></dict>
	<key>StandardOutPath</key><string>${xml(join(home, 'Library', 'Logs', 'agent-logs-archive.log'))}</string>
	<key>StandardErrorPath</key><string>${xml(join(home, 'Library', 'Logs', 'agent-logs-archive.log'))}</string>
	<key>LowPriorityIO</key><true/>
	<key>Nice</key><integer>10</integer>
</dict>
</plist>
`;
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function main() {
	const { values } = parseArgs({
		options: { dest: { type: 'string' }, 'min-age-days': { type: 'string', default: '2' }, 'print-plist': { type: 'boolean', default: false } }
	});
	if (values['print-plist']) {
		process.stdout.write(plist(process.execPath, resolve(import.meta.filename), homedir()));
		return;
	}
	const minAgeDays = Number(values['min-age-days']);
	if (!Number.isFinite(minAgeDays) || minAgeDays < 0) {
		console.error('--min-age-days: a number of days, 0 or more');
		process.exit(2);
	}
	const dest = values.dest ?? join(homedir(), 'Archives', 'agent-logs');
	const started = Date.now();
	console.log(`${new Date(started).toISOString()} archive to ${dest}`);
	const counts = await archiveFiles(dest, sources(), started, minAgeDays);
	for (const [agent, count] of Object.entries(counts)) {
		console.log(`${agent}: ${count.archived} archived (${mb(count.bytesIn)} to ${mb(count.bytesOut)}), ${count.unchanged} unchanged, ${count.recent} too recent`);
	}
	const snapshot = await snapshotOpencode(dest, opencodeDatabase(), started);
	console.log(typeof snapshot === 'string' ? `opencode: no snapshot, ${snapshot}` : `opencode: snapshot (${mb(snapshot.bytesIn)} to ${mb(snapshot.bytesOut)})`);
	console.log(`Done in ${Math.round((Date.now() - started) / 1000)} s.`);
}

if (import.meta.main) await main();
