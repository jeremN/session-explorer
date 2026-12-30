import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { priceEvents } from '../session-explorer/build.ts';
import { parseSession } from '../session-explorer/parse.ts';
import { SQL, opencodeReader } from './opencode.ts';

const temp = mkdtempSync(join(tmpdir(), 'opencode-reader-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const AT = Date.UTC(2026, 1, 10);
const COLUMNS = 'id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT, time_updated INTEGER';

function database(name: string, tables: 'both' | 'one' | 'none' = 'both') {
	const path = join(temp, `${name}.db`);
	const db = new DatabaseSync(path);
	db.exec('CREATE TABLE credential (token TEXT)');
	if (tables !== 'none') db.exec(`CREATE TABLE session (${COLUMNS}); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT)`);
	if (tables === 'both') db.exec(`CREATE TABLE session_v2 (${COLUMNS}, fork_session_id TEXT); CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)`);
	let n = 0;
	return {
		path,
		session: (table: 'session' | 'session_v2', id: string, { parent = null, updated = AT, fork }: { parent?: string | null; updated?: number; fork?: string } = {}) => {
			db.prepare(`INSERT INTO ${table} (id, parent_id, directory, title, version, time_updated) VALUES (?, ?, '/work/my.app', ?, '2.3.2', ?)`).run(id, parent, `title ${id}`, updated);
			if (fork) db.prepare('UPDATE session_v2 SET fork_session_id = ? WHERE id = ?').run(fork, id);
		},
		v1: (session: string, data: object, parts: object[] = []) => {
			const id = `m${String(++n).padStart(3, '0')}`;
			db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, session, n, JSON.stringify(data));
			for (const [index, part] of parts.entries()) db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(`${id}-${index}`, id, session, JSON.stringify(part));
		},
		v2: (session: string, type: string, data: object) => db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(`n${++n}`, session, type, n, JSON.stringify(data)),
		raw: (sql: string) => db.exec(sql)
	};
}
const time = (second: number) => ({ created: AT + second * 1000, completed: AT + second * 1000 + 500 });
const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } };
const kinds = (rows: unknown[]) => parseSession(rows)!.events.map(({ kind, tool, target }) => [kind, tool, target].filter(Boolean).join(' '));
const refsOf = (path: string, options: object = {}) => [...opencodeReader(path).list({ projects: /./, ...options })].sort((a, b) => a.id.localeCompare(b.id));
const readOne = (path: string) => opencodeReader(path).read(refsOf(path)[0]);

test('no database gives no session', () => {
	assert.deepEqual(refsOf(join(temp, 'absent.db')), []);
});

test('opencode 2: prompts, calls, results, tokens and a cost that is known only above 0', () => {
	const db = database('two');
	db.session('session_v2', 'ses_a');
	db.v2('ses_a', 'system', { text: 'x', time: time(0) });
	db.v2('ses_a', 'user', { text: 'Fix it', time: time(1) });
	db.v2('ses_a', 'assistant', {
		time: time(2), model: { id: 'model-a', providerID: 'p' }, tokens, cost: 0.5,
		content: [
			{ type: 'reasoning', text: 'x' },
			{ type: 'tool', id: 't1', name: 'shell', time: time(2), state: { status: 'completed', input: { command: 'npm test' }, metadata: { exit: 1 }, content: [{ type: 'text', text: 'bad' }] } },
			{ type: 'tool', id: 't2', name: 'edit', time: time(3), state: { status: 'completed', input: { path: '/work/my.app/a.ts' } } },
			{ type: 'tool', id: 't3', name: 'read', time: time(4), state: { status: 'error', input: { path: '/work/my.app/b.ts' }, error: { type: 'tool.execution', message: 'absent' } } },
			{ type: 'tool', id: 't4', name: 'shell', time: { created: AT + 5000 }, state: { status: 'running', input: { command: 'sleep 9' } } }
		]
	});
	db.v2('ses_a', 'assistant', { time: time(6), model: { id: 'model-b' }, tokens, cost: 0, content: [], error: { type: 'aborted', message: 'x' } });
	db.v2('ses_a', 'assistant', { time: time(7), model: { id: 'model-b' }, content: [] });
	const { rows, unknown, problems } = readOne(db.path);
	assert.deepEqual(kinds(rows), ['prompt', 'error Bash npm test', 'llm', 'edit Edit a.ts', 'error Read b.ts', 'tool Bash sleep 9', 'llm', 'interrupt']);
	const parsed = parseSession(rows)!;
	assert.equal(parsed.title, 'title ses_a');
	assert.equal(parsed.events[1].msg, 'Exit code 1');
	const llms = priceEvents(parsed.events, { 'model-a': { input: 9, output: 9 } }).filter(({ kind }) => kind === 'llm');
	assert.deepEqual(llms.map(({ tok, cost }) => [tok!.fresh, tok!.cr, tok!.cw5m, tok!.out, cost]), [[10, 100, 3, 7, 0.5], [10, 100, 3, 7, null]]);
	assert.deepEqual([unknown, problems], [[], []]);
});

test('opencode 1: the parts of the messages give the same rows', () => {
	const db = database('one', 'one');
	db.session('session', 'ses_a');
	db.v1('ses_a', { role: 'user', time: time(1) }, [{ type: 'text', text: 'Fix it' }, { type: 'text', synthetic: true, text: 'added' }]);
	db.v1('ses_a', { role: 'assistant', time: time(2), modelID: 'model-a', tokens, cost: 0.25 }, [
		{ type: 'step-start' },
		{ type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'ls' }, output: 'a', metadata: { exit: 0 }, time: { start: AT + 2000, end: AT + 2100 } } },
		{ type: 'tool', tool: 'write', callID: 'c2', state: { status: 'error', input: { filePath: '/work/my.app/a.ts' }, error: 'refused', time: { start: AT + 2200, end: AT + 2300 } } }
	]);
	const { rows } = readOne(db.path);
	assert.deepEqual(kinds(rows), ['prompt', 'tool Bash ls', 'error Write a.ts', 'llm']);
	const parsed = parseSession(rows)!;
	assert.deepEqual([parsed.events[0].msg, parsed.events[2].msg, parsed.events[3].cost], ['Fix it', 'refused', 0.25]);
});

test('a session in both sets is read once, from the second; one with no second message comes from the first', () => {
	const db = database('both');
	for (const id of ['ses_a', 'ses_b']) {
		db.session('session', id);
		db.session('session_v2', id);
		db.v1(id, { role: 'user', time: time(1) }, [{ type: 'text', text: 'one' }]);
	}
	db.v2('ses_a', 'user', { text: 'two', time: time(1) });
	assert.deepEqual(refsOf(db.path).map(({ id, project }) => [id, project]), [['opencode:ses_a', '-work-my-app'], ['opencode:ses_b', '-work-my-app']]);
	const reader = opencodeReader(db.path);
	assert.deepEqual(refsOf(db.path).map((ref) => parseSession(reader.read(ref).rows)!.events[0].msg), ['two', 'one']);
});

test('the window, the project, a child session, a fork and a bad id', () => {
	const db = database('list');
	db.session('session_v2', 'ses_top');
	db.session('session_v2', 'ses_kid', { parent: 'ses_top' });
	db.session('session_v2', 'ses_old', { updated: AT - 1 });
	db.session('session_v2', 'ses_zfork', { fork: 'ses_top' });
	db.session('session_v2', '../x');
	db.v2('ses_top', 'assistant', { time: time(1), tokens, content: [{ type: 'tool', id: 't', name: 'bash', time: time(1), state: { status: 'completed', input: { command: 'ls' } } }] });
	db.v2('ses_kid', 'assistant', { time: time(2), tokens, content: [{ type: 'tool', id: 't', name: 'bash', time: time(2), state: { status: 'completed', input: { command: 'pwd' } } }] });
	db.v2('ses_zfork', 'user', { text: 'copy', time: time(1) });
	const problems: string[] = [];
	const refs = refsOf(db.path, { sinceMs: AT, onProblem: (message: string) => problems.push(message) });
	assert.deepEqual(refs.map(({ id, files }) => [id, files]), [['opencode:ses_top', ['ses_kid']], ['opencode:ses_zfork', []]]);
	assert.deepEqual(problems, ['opencode: the id of a session is not a plain name']);
	assert.deepEqual(refsOf(db.path, { projects: /^-other/ }), []);
	const { rows, subagents } = opencodeReader(db.path).read(refs[0]);
	assert.deepEqual(subagents, { ses_kid: { agentType: 'subagent', description: 'title ses_kid', parentId: '' } });
	assert.deepEqual(parseSession(rows, subagents)!.events.filter(({ kind }) => kind === 'tool').map(({ agent, target }) => [agent, target]), [[0, 'ls'], [1, 'pwd']]);
	assert.deepEqual(opencodeReader(db.path).read(refs[1]), { rows: [], subagents: {}, unknown: ['commands', 'requests'], problems: [] });
});

test('a child session names its parent: the main session, or another child', () => {
	const db = database('parents');
	db.session('session_v2', 'ses_top');
	db.session('session_v2', 'ses_kid', { parent: 'ses_top' });
	db.session('session_v2', 'ses_grand', { parent: 'ses_kid' });
	for (const [id, second] of [['ses_top', 1], ['ses_kid', 2], ['ses_grand', 3]] as const) db.v2(id, 'assistant', { time: time(second), tokens, content: [{ type: 'tool', id: 't', name: 'bash', time: time(second), state: { status: 'completed', input: { command: 'ls' } } }] });
	const [ref] = refsOf(db.path);
	const { rows, subagents } = opencodeReader(db.path).read(ref);
	assert.deepEqual([subagents.ses_kid.parentId, subagents.ses_grand.parentId], ['', 'ses_kid']);
	const { agents } = parseSession(rows, subagents)!;
	const kid = agents.findIndex((agent) => agent.id === 'ses_kid') + 1;
	assert.deepEqual([agents.find((agent) => agent.id === 'ses_kid'), agents.find((agent) => agent.id === 'ses_grand')], [
		{ id: 'ses_kid', name: 'subagent', description: 'title ses_kid', parent: 0 },
		{ id: 'ses_grand', name: 'subagent', description: 'title ses_grand', parent: kid }
	]);
});

test('an unknown kind is a problem, and a session of unknown kinds fails', () => {
	const db = database('strange');
	db.session('session_v2', 'ses_a');
	db.v2('ses_a', 'user', { text: 'x', time: time(1) });
	db.v2('ses_a', 'brand_new', {});
	assert.deepEqual(readOne(db.path).problems, ['opencode 2.3.2: 1 rows of the unknown kind message brand_new']);
	db.v2('ses_a', 'brand_new', {});
	assert.throws(() => readOne(db.path), /opencode 2\.3\.2: more than half/);
});

test('a database with no known table, and a file that is no database, are problems', () => {
	const problems: string[] = [];
	const onProblem = (message: string) => problems.push(message);
	assert.deepEqual(refsOf(database('none', 'none').path, { onProblem }), []);
	const bad = join(temp, 'bad.db');
	writeFileSync(bad, 'not a database, only text that is long enough to be refused by the header check of SQLite, repeated.'.repeat(20));
	assert.deepEqual(refsOf(bad, { onProblem }), []);
	assert.equal(problems[0], 'opencode: the database has no known table of sessions');
	assert.match(problems[1], /^opencode: the database cannot be read/);
});

test('the reader reads five tables, with named columns, and writes nothing', () => {
	const tables = Object.values(SQL).map((sql) => /^SELECT (?:DISTINCT )?[a-z_, ]+ FROM ([a-z_0-9]+)\b(?: WHERE session_id = \?)?(?: ORDER BY [a-z_, ]+)?$/.exec(sql)?.[1]);
	assert.deepEqual(new Set(tables), new Set(['session', 'session_v2', 'session_message', 'message', 'part']));
	const source = readFileSync(join(import.meta.dirname, 'opencode.ts'), 'utf8');
	assert.deepEqual([...source.matchAll(/\.(?:prepare|exec)\((.*?)\)/g)].map(([, sql]) => sql).filter((sql) => sql !== 'sql' && !/^SQL\.\w+$/.test(sql) && !/^text\(/.test(sql)), []);
	assert.match(source, /readOnly: true/);
});
