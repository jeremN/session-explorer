import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { claudeReader } from './claude.ts';

const temp = mkdtempSync(join(tmpdir(), 'claude-reader-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const ids = (refs: Iterable<{ id: string }>) => [...refs].map(({ id }) => id).sort();

test('no Claude Code folder gives no session', () => {
	assert.deepEqual(ids(claudeReader(join(temp, 'absent')).list({ projects: /./ })), []);
});

test('the list keeps the projects of the regex and the files of the window', () => {
	const root = join(temp, 'list');
	for (const [project, id, seconds] of [['-a', 'new', 2000], ['-a', 'old', 1000], ['-b', 'other', 2000]] as const) {
		mkdirSync(join(root, project), { recursive: true });
		const path = join(root, project, `${id}.jsonl`);
		writeFileSync(path, '');
		utimesSync(path, seconds, seconds);
	}
	const reader = claudeReader(root);
	assert.deepEqual(ids(reader.list({ projects: /^-a$/ })), ['new', 'old']);
	assert.deepEqual(ids(reader.list({ projects: /^-a$/, sinceMs: 2_000_000 })), ['new']);
});

test('a session gives its rows, then the rows and the meta of its subagents; a cut line is left out', () => {
	const dir = join(temp, 'read', '-a');
	mkdirSync(join(dir, 's', 'subagents'), { recursive: true });
	writeFileSync(join(dir, 's.jsonl'), '{"n":1}\n{"n":2}\n{"n":');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.jsonl'), '{"n":3}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.meta.json'), '{"agentType":"Explore","description":"Look","secret":1}');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.jsonl'), '{"n":4}\n');
	const reader = claudeReader(join(temp, 'read'));
	const [ref] = reader.list({ projects: /./ });
	const { rows, subagents } = reader.read(ref);
	assert.deepEqual(rows.map((row) => (row as { n: number }).n).sort(), [1, 2, 3, 4]);
	assert.deepEqual(rows.slice(0, 2), [{ n: 1 }, { n: 2 }]);
	assert.deepEqual(subagents, { x: { agentType: 'Explore', description: 'Look' } });
});

test('the meta of a subagent keeps the id of the tool call that started it', () => {
	const dir = join(temp, 'launch', '-a');
	mkdirSync(join(dir, 's', 'subagents'), { recursive: true });
	writeFileSync(join(dir, 's.jsonl'), '{"n":1}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.jsonl'), '{"n":2}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-x.meta.json'), '{"agentType":"Explore","description":"Look","toolUseId":"toolu_1","spawnDepth":1}');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.jsonl'), '{"n":3}\n');
	writeFileSync(join(dir, 's', 'subagents', 'agent-y.meta.json'), '{"agentType":"Plan","description":"Plan","toolUseId":7}');
	const reader = claudeReader(join(temp, 'launch'));
	const [ref] = reader.list({ projects: /./ });
	assert.deepEqual(reader.read(ref).subagents, {
		x: { agentType: 'Explore', description: 'Look', toolUseId: 'toolu_1' },
		y: { agentType: 'Plan', description: 'Plan' }
	});
});
