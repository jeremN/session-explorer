import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Reader, SessionRef } from '../readers/reader.ts';
import { searchParams, searchSessions, snippetOf, textsOf } from './search.ts';
import { renderHits } from './viewer/search.mjs';

// Invented sessions in the Claude Code row format, as every reader gives them.
const user = (text: unknown, at = '2026-12-01T10:00:00Z') => ({ type: 'user', timestamp: at, message: { role: 'user', content: text } });
const assistant = (content: unknown[], at = '2026-12-01T10:00:05Z') => ({ type: 'assistant', timestamp: at, message: { role: 'assistant', content } });
const SESSIONS: Record<string, unknown[]> = {
	one: [user('Fix the flaky pagination test'), assistant([{ type: 'text', text: 'The pagination helper adds one item too many.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test -- pagination' } }])],
	two: [user([{ type: 'tool_result', tool_use_id: 't1', content: 'pagination output' }, { type: 'text', text: 'Add a dark theme' }]), assistant([{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/repo/theme.css', new_string: 'color: black' } }])],
	three: [user('Nothing to see')]
};
const reader = (agent: Reader['agent'], ids: string[], onRead: (id: string) => void = () => {}): Reader => ({
	agent,
	list: () => ids.map((id): SessionRef => ({ id, project: `-work-${id}`, path: `/nowhere/${id}.jsonl` })),
	read: (ref) => {
		onRead(ref.id);
		return { rows: SESSIONS[ref.id], subagents: {} };
	}
});

test('textsOf: prompts, assistant text and tool calls, never the tool results', () => {
	assert.deepEqual(
		textsOf(SESSIONS.two).map(({ kind, text }) => [kind, text]),
		[
			['prompt', 'Add a dark theme'],
			['tool', 'Edit /repo/theme.css color: black']
		]
	);
	assert.deepEqual(
		textsOf(SESSIONS.one).map(({ kind }) => kind),
		['prompt', 'assistant', 'tool']
	);
	assert.equal(textsOf(SESSIONS.one)[2].text, 'Bash pnpm test -- pagination');
});

test('snippetOf: about 160 characters around the hit, spaces folded, ellipsis on a cut side', () => {
	const text = `${'a '.repeat(200)}needle${' b'.repeat(200)}`;
	const snippet = snippetOf(text, text.indexOf('needle'), 'needle'.length);
	assert.ok(snippet.includes('needle'));
	assert.ok(snippet.length <= 164, String(snippet.length));
	assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
	assert.equal(snippetOf('short\n\n  text with needle', 18, 6), 'short text with needle');
});

test('searchSessions: case-insensitive hits with session, agent, project, kind and time', () => {
	const result = searchSessions([reader('claude', ['one', 'two', 'three']), reader('codex', ['two'])], 'PAGINATION');
	assert.equal(result.scanned, 4);
	assert.equal(result.stopped, undefined);
	assert.deepEqual(
		result.hits.map(({ session, agent, project, kind, at }) => [session, agent, project, kind, at]),
		[
			['one', 'claude', '-work-one', 'prompt', '2026-12-01T10:00:00Z'],
			['one', 'claude', '-work-one', 'assistant', '2026-12-01T10:00:05Z'],
			['one', 'claude', '-work-one', 'tool', '2026-12-01T10:00:05Z']
		]
	);
	// The tool result of session two holds the word too, and it is not searched.
	assert.deepEqual(searchSessions([reader('claude', ['two'])], 'theme').hits.map((hit) => hit.kind), ['prompt', 'tool']);
});

test('searchSessions: the caps stop the scan and say why', () => {
	const byResults = searchSessions([reader('claude', ['one', 'one', 'one'])], 'pagination', { limit: 2 });
	assert.equal(byResults.hits.length, 2);
	assert.equal(byResults.stopped, 'results');
	// At most 3 hits per session: the other sessions get their turn.
	assert.equal(searchSessions([reader('claude', ['one'])], 'a', { minLength: 1 }).hits.length, 3);
	const read: string[] = [];
	const bySessions = searchSessions([reader('claude', ['three', 'three', 'three'], (id) => read.push(id))], 'pagination', { maxSessions: 2 });
	assert.deepEqual([bySessions.scanned, bySessions.stopped, read.length], [2, 'sessions', 2]);
	let clock = 0;
	const byTime = searchSessions([reader('claude', ['three', 'three', 'three'])], 'pagination', { budgetMs: 10, now: () => (clock += 6) });
	assert.equal(byTime.stopped, 'time');
	assert.ok(byTime.scanned < 3);
});

test('searchSessions: a session that cannot be read is skipped', () => {
	const broken: Reader = { ...reader('claude', ['one', 'two']), read: (ref) => {
		if (ref.id === 'one') throw new Error('bad file');
		return { rows: SESSIONS[ref.id], subagents: {} };
	} };
	assert.deepEqual(searchSessions([broken], 'theme').hits.map((hit) => hit.session), ['two', 'two']);
});

test('searchParams: the query and the caps from the URL, with bounds', () => {
	assert.deepEqual(searchParams(new URLSearchParams('q=%20flaky%20&limit=20&days=7')), { query: 'flaky', limit: 20, days: 7 });
	assert.deepEqual(searchParams(new URLSearchParams('q=flaky')), { query: 'flaky', limit: 50, days: 30 });
	assert.throws(() => searchParams(new URLSearchParams('q=ab')), /3 caractères/);
	assert.throws(() => searchParams(new URLSearchParams('')), /3 caractères/);
	assert.throws(() => searchParams(new URLSearchParams(`q=${'x'.repeat(201)}`)), /200 caractères/);
	assert.throws(() => searchParams(new URLSearchParams('q=flaky&limit=0')), /limit/);
	assert.throws(() => searchParams(new URLSearchParams('q=flaky&limit=201')), /limit/);
	assert.throws(() => searchParams(new URLSearchParams('q=flaky&days=366')), /days/);
	assert.throws(() => searchParams(new URLSearchParams('q=flaky&days=x')), /days/);
});

test('renderHits: escapes the snippet, links a known session, and says why the scan stopped', () => {
	const result = { hits: [{ session: 'one', agent: 'codex', project: '-p', kind: 'tool', at: '2026-12-01T10:00:00Z', snippet: '<img src=x onerror=alert(1)> pnpm test' }, { session: 'gone', agent: 'claude', project: '-p', kind: 'prompt', snippet: 'old' }], scanned: 12, stopped: 'time' };
	const html = renderHits(result, new Set(['one']));
	assert.doesNotMatch(html, /<img/);
	assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; pnpm test/);
	assert.match(html, /<a class="sess" href="#one@0">/);
	assert.match(html, /Codex · outil · /);
	assert.doesNotMatch(html, /href="#gone/);
	assert.match(html, /hors de l’index : relancez le build/);
	assert.match(html, /^<li class="note">2 résultats, 12 sessions lues\. Arrêt après le temps maximal/);
	assert.match(renderHits({ hits: [], scanned: 1 }, new Set()), /^<li class="note">Aucun résultat dans 1 session lue\. Essayez un autre mot ou une partie du mot\.<\/li>$/);
	// A session id is escaped in the link too.
	assert.match(renderHits({ hits: [{ session: 'a"b', agent: 'claude', project: '-p', kind: 'prompt', snippet: 'x' }], scanned: 1 }, new Set(['a"b'])), /href="#a&quot;b@0"/);
});
