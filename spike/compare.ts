import assert from 'node:assert/strict';
import { parseExpectations } from '../session-explorer/expect.ts';
import { parseExpectationsZod } from './expect-zod.ts';
import { parseExpectationsEffect } from './expect-effect.ts';
const good = [
	{ name: 'ran tests', count: 'testRuns', min: 1 },
	{ name: 'tested after last edit', after: 'test', last: 'edit' },
	{ name: 'explored', before: 'explore', first: 'edit' },
	{ name: 'pnpm', skill: 'pnpm' },
	{ name: 'no lock', edits: { never: ['**/pnpm-lock.yaml'] }, projects: '^web' },
	{ name: 'docs', brain: 'before' },
	{ name: 'old', off: true }
];
const bad: Array<[string, unknown]> = [
	['not array', {}],
	['empty name', [{ name: '', count: 'testRuns', min: 1 }]],
	['duplicate', [{ name: 'a', count: 'testRuns', min: 1 }, { name: 'a', brain: 'before' }]],
	['two kinds', [{ name: 'a', count: 'testRuns', brain: 'before', min: 1 }]],
	['no kind', [{ name: 'a' }]],
	['unknown metric', [{ name: 'a', count: 'nothing', min: 1 }]],
	['count no bound', [{ name: 'a', count: 'testRuns' }]],
	['min above max', [{ name: 'a', count: 'testRuns', min: 3, max: 1 }]],
	['negative min', [{ name: 'a', count: 'testRuns', min: -1 }]],
	['bad step', [{ name: 'a', after: 'tests', last: 'edit' }]],
	['extra key', [{ name: 'a', after: 'test', last: 'edit', min: 1 }]],
	['bad regex', [{ name: 'a', brain: 'before', projects: '(' }]],
	['edits empty', [{ name: 'a', edits: {} }]],
	['edits bad glob', [{ name: 'a', edits: { never: [] } }]],
	['off with kind', [{ name: 'a', off: true, brain: 'before' }]]
];
for (const parse of [parseExpectationsZod, parseExpectationsEffect]) assert.deepEqual(parse(good, 'x'), parseExpectations(good, 'x'), parse.name);
console.log('good lists: same output for zod and Effect');
const msg = (f: (raw: unknown, at: string) => unknown, raw: unknown) => { try { f(raw, 'expectations'); return 'NO ERROR'; } catch (e) { return (e as Error).message; } };
for (const [label, raw] of bad) {
	console.log(`\n## ${label}`);
	console.log('  hand  : ' + msg(parseExpectations, raw));
	console.log('  zod   : ' + msg(parseExpectationsZod, raw).replace(/\n/g, ' ').slice(0, 220));
	console.log('  effect: ' + msg(parseExpectationsEffect, raw).replace(/\n/g, ' ').slice(0, 220));
}
