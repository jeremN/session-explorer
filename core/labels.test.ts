import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkLabel, findingKey, LabelError, readLabels, saveLabel } from './labels.ts';
import { LABELS } from './schema.ts';

// An invented eval: one run with one grade of two findings, one run with an error.
const finding = (summary: string, line: number) => ({ severity: 'important', summary, file: 'src/a.js', line, sample: 0 });
const EV = {
	id: 'demo',
	runs: [
		{ id: 'a-1', grades: { review: { status: 'ok', id: 'g1', flagged: true, findings: [finding('a null is not checked', 4), finding('a name is wrong', 9)] } } },
		{ id: 'a-2', grades: { review: { status: 'error', id: 'g2', findings: [] } } }
	]
};
const AT = new Date('2026-12-10T10:00:00.000Z');

test('findingKey: the same finding gives the same key, another summary another key', () => {
	assert.equal(findingKey(finding('x', 1)), findingKey(finding('x', 1)));
	assert.notEqual(findingKey(finding('x', 1)), findingKey(finding('y', 1)));
	assert.notEqual(findingKey(finding('x', 1)), findingKey(finding('x', 2)));
	assert.match(findingKey(finding('x', 1)), /^[0-9a-f]{16}$/);
});

test('checkLabel: a run label and a finding label of the current grade pass', () => {
	assert.deepEqual(checkLabel(EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect' }), { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect' });
	const key = findingKey(EV.runs[0].grades.review.findings[1]);
	assert.deepEqual(checkLabel(EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 1, key, verdict: 'false', note: 'it is right' }), {
		run: 'a-1',
		grader: 'review',
		gradeId: 'g1',
		level: 'finding',
		finding: 1,
		key,
		verdict: 'false',
		note: 'it is right'
	});
	assert.equal(checkLabel(EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: null }).verdict, null);
});

test('checkLabel: a wrong field is a 400, a label of old data is a 409', () => {
	const status = (input: unknown) => {
		try {
			checkLabel(EV, input);
			return 200;
		} catch (error) {
			assert.ok(error instanceof LabelError);
			return error.status;
		}
	};
	const run = { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect' };
	assert.equal(status({ ...run, verdict: 'real' }), 400, 'a finding verdict on a run');
	assert.equal(status({ ...run, extra: 1 }), 400, 'an unknown field');
	assert.equal(status({ ...run, note: 'x'.repeat(201) }), 400, 'a note too long');
	assert.equal(status({ ...run, note: 'a\u0007b' }), 400, 'a control character');
	assert.equal(status({ ...run, level: 'finding', verdict: 'real' }), 400, 'a finding label with no index');
	assert.equal(status({ ...run, run: 'zz' }), 409, 'an unknown run');
	assert.equal(status({ ...run, grader: 'other' }), 409, 'an unknown grader');
	assert.equal(status({ ...run, gradeId: 'old' }), 409, 'an old grade');
	assert.equal(status({ ...run, run: 'a-2', gradeId: 'g2' }), 200, 'a run label on an error grade is kept: the kappa skips it');
	assert.equal(status({ ...run, level: 'finding', finding: 5, key: 'abcdef0123456789', verdict: 'real' }), 409, 'no such finding');
	assert.equal(status({ ...run, level: 'finding', finding: 0, key: 'abcdef0123456789', verdict: 'real' }), 409, 'a finding that changed');
	assert.equal(status({ ...run, run: '__proto__' }), 409, 'a key of Object.prototype is no run');
	assert.equal(status({ ...run, grader: 'constructor' }), 409, 'a key of Object.prototype is no grader');
});

test('saveLabel: a new verdict replaces the old one, a null verdict deletes it, the file is valid JSON', () => {
	const dir = mkdtempSync(join(tmpdir(), 'labels-'));
	const key = findingKey(EV.runs[0].grades.review.findings[0]);
	saveLabel(dir, EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'defect' }, AT);
	saveLabel(dir, EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 0, key, verdict: 'real' }, AT);
	saveLabel(dir, EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'run', verdict: 'no-defect', note: 'checked' }, AT);
	let saved = readLabels(dir);
	assert.equal(saved?.schema, LABELS);
	assert.equal(saved?.evalId, 'demo');
	assert.deepEqual(
		saved?.labels.map((label) => [label.level, label.verdict, label.note]),
		[
			['finding', 'real', undefined],
			['run', 'no-defect', 'checked']
		]
	);
	saveLabel(dir, EV, { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 0, key, verdict: null }, AT);
	saved = readLabels(dir);
	assert.deepEqual(
		saved?.labels.map((label) => label.level),
		['run']
	);
	assert.deepEqual(readdirSync(dir), ['labels.json'], 'no temporary file is left');
	assert.equal(JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf8')).labels[0].at, AT.toISOString());
});

test('readLabels: no file is no label, a broken file is an error that names the field', () => {
	const dir = mkdtempSync(join(tmpdir(), 'labels-'));
	assert.equal(readLabels(dir), undefined);
	writeFileSync(join(dir, 'labels.json'), JSON.stringify({ schema: LABELS, evalId: 'demo', labels: [{ run: 'a-1' }] }));
	assert.throws(() => readLabels(dir), /labels\.json\.labels\[0\]/);
});

test('checkLabel: a relevance verdict, a reason with "not-relevant" only, an unknown reason is a 400', () => {
	const key = findingKey(EV.runs[0].grades.review.findings[0]);
	const base = { run: 'a-1', grader: 'review', gradeId: 'g1', level: 'finding', finding: 0, key };
	assert.equal(checkLabel(EV, { ...base, verdict: 'relevant' }).verdict, 'relevant');
	assert.deepEqual(checkLabel(EV, { ...base, verdict: 'not-relevant', reason: 'theoretical' }), { ...base, verdict: 'not-relevant', reason: 'theoretical' });
	assert.throws(() => checkLabel(EV, { ...base, verdict: 'relevant', reason: 'rare' }), (error: LabelError) => error.status === 400 && /reason/.test(error.message));
	assert.throws(() => checkLabel(EV, { ...base, verdict: 'not-relevant', reason: 'boring' }), (error: LabelError) => error.status === 400 && /reason/.test(error.message));
});
