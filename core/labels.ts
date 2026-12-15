// The labels that a person gives to the grader output of an eval: labels.json, next to eval.json.
// Design: docs/superpowers/specs/2026-12-10-human-labels-design.md.
// A label holds ids, a verdict, a date and an optional note. It never holds a transcript text or a finding text.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import { parseOrThrow } from './zod.ts';
import { LABEL_QUEUE, LABELS } from './schema.ts';

export const LABELS_FILE = 'labels.json';
export const QUEUE_FILE = 'label-queue.json';
const NOTE_MAX = 200;

export type RunVerdict = 'defect' | 'no-defect';
// A finding is relevant when it deserves an action. A finding that is not relevant can name its reason. "real" and
// "false" are the verdicts of the first version: they stay readable.
export type FindingVerdict = 'relevant' | 'not-relevant' | 'real' | 'false';
export const REASONS = ['rare', 'theoretical', 'false', 'off-topic'] as const;
export type Reason = (typeof REASONS)[number];
type Base = { run: string; grader: string; gradeId: string; note?: string; at: string };
export type Label = (Base & { level: 'run'; verdict: RunVerdict }) | (Base & { level: 'finding'; finding: number; key: string; verdict: FindingVerdict; reason?: Reason });
export type Labels = { schema: typeof LABELS; evalId: string; labels: Label[] };

// The parts of eval.json that a label names. A grade of an older runner has no id: its id is ''.
type LabelFinding = { file?: string; line?: number; sample?: number; summary: string };
type LabelGrade = { id?: string; findings: LabelFinding[] };
export type LabelledEval = { id: string; runs: { id: string; grades?: Record<string, LabelGrade> }[] };

// A label that the page sends. A null verdict deletes the label.
export type LabelInput = (Omit<Extract<Label, { level: 'run' }>, 'at' | 'verdict'> & { verdict: RunVerdict | null }) | (Omit<Extract<Label, { level: 'finding' }>, 'at' | 'verdict'> & { verdict: FindingVerdict | null });

/** True when a finding label says the finding deserves an action. */
export const isRelevant = (verdict: FindingVerdict) => verdict === 'relevant' || verdict === 'real';

// `status`: the HTTP status of the write route. 400: the request is wrong. 409: the page shows old data.
export class LabelError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

// The key of a finding: it changes when the grader runs again and gives another finding at this index.
export function findingKey(finding: LabelFinding): string {
	return createHash('sha256')
		.update(JSON.stringify([finding.file ?? '', finding.line ?? 0, finding.sample ?? 0, finding.summary]))
		.digest('hex')
		.slice(0, 16);
}

const id = z.string({ error: 'required string' }).min(1, 'required non-empty string').max(200, 'at most 200 characters');
// A control character could change the look of the page or of a terminal.
const note = z
	.string({ error: 'required string' })
	.max(NOTE_MAX, `at most ${NOTE_MAX} characters`)
	.refine((text) => !/[\u0000-\u001f\u007f]/.test(text), 'no control character');
const common = { run: id, grader: id, gradeId: z.string({ error: 'required string' }).max(200, 'at most 200 characters'), note: note.optional() };
const runFields = { ...common, level: z.literal('run') };
const findingFields = { ...common, level: z.literal('finding'), finding: z.number({ error: 'required integer' }).int('required integer').min(0, 'required integer >= 0'), key: z.string({ error: 'required string' }).regex(/^[0-9a-f]{16}$/, 'required key of 16 hex characters') };
const findingVerdict = z.enum(['relevant', 'not-relevant', 'real', 'false'], { error: 'required "relevant", "not-relevant" or null' });
const reason = z.enum(REASONS, { error: `required one of ${REASONS.join(', ')}` });
const levelOf = (raw: unknown) => (typeof raw === 'object' && raw !== null && 'level' in raw ? raw.level : undefined);

const inputSchema = z.unknown().transform((raw, context): LabelInput => {
	const level = levelOf(raw);
	const schema =
		level === 'run'
			? z.strictObject({ ...runFields, verdict: z.enum(['defect', 'no-defect'], { error: 'required "defect", "no-defect" or null' }).nullable() })
			: level === 'finding'
				? z.strictObject({ ...findingFields, verdict: findingVerdict.nullable(), reason: reason.optional() }).refine((input) => !input.reason || input.verdict === 'not-relevant', { path: ['reason'], message: 'a reason goes with "not-relevant" only' })
				: undefined;
	if (!schema) {
		context.addIssue({ code: 'custom', path: ['level'], message: 'required "run" or "finding"' });
		return z.NEVER;
	}
	const parsed = schema.safeParse(raw);
	if (parsed.success) return parsed.data as LabelInput;
	const [issue] = parsed.error.issues;
	context.addIssue({ code: 'custom', path: issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path, message: issue.message });
	return z.NEVER;
});

const labelSchema = z.union([z.strictObject({ ...runFields, verdict: z.enum(['defect', 'no-defect']), at: z.string() }), z.strictObject({ ...findingFields, verdict: findingVerdict, reason: reason.optional(), at: z.string() })], { error: 'required run or finding label' });
const labelsSchema = z.strictObject({ schema: z.literal(LABELS, { error: `required "${LABELS}"` }), evalId: z.string({ error: 'required string' }), labels: z.array(labelSchema, { error: 'required array' }) });

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.hasOwn(record, key) ? record[key] : undefined);

// Checks a label that the page sends against the eval as it is now. Throws a LabelError.
export function checkLabel(ev: LabelledEval, raw: unknown): LabelInput {
	let input: LabelInput;
	try {
		input = parseOrThrow(inputSchema, raw, 'label');
	} catch (error) {
		throw new LabelError(400, (error as Error).message);
	}
	const run = ev.runs.find((item) => item.id === input.run);
	if (!run) throw new LabelError(409, `no run "${input.run}" in this eval: reload the page`);
	const grade = own(run.grades, input.grader);
	if (!grade) throw new LabelError(409, `no grade of "${input.grader}" on run "${input.run}": reload the page`);
	if ((grade.id ?? '') !== input.gradeId) throw new LabelError(409, 'the run was graded again: reload the page');
	if (input.level === 'finding') {
		const finding = grade.findings[input.finding];
		if (!finding || findingKey(finding) !== input.key) throw new LabelError(409, 'this finding changed: reload the page');
	}
	return input;
}

// No file: no label. A broken file is an error that names the field.
export function readLabels(dir: string): Labels | undefined {
	const file = join(dir, LABELS_FILE);
	if (!existsSync(file)) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		throw new Error(`${file}: not valid JSON`);
	}
	return parseOrThrow(labelsSchema, raw, LABELS_FILE) as Labels;
}

const sameTarget = (label: Label, input: LabelInput) => label.run === input.run && label.grader === input.grader && label.level === input.level && (label.level === 'run' || (input.level === 'finding' && label.finding === input.finding));

// Checks the label, then writes labels.json: one label per run, grader and finding. A new verdict replaces the old one, a
// null verdict deletes it. The write goes to a temporary file, then a rename: a crash cannot leave half a file.
export function saveLabel(dir: string, ev: LabelledEval, raw: unknown, now = new Date()): Labels {
	const input = checkLabel(ev, raw);
	const saved = readLabels(dir);
	const kept = (saved?.labels ?? []).filter((label) => !sameTarget(label, input));
	const labels: Label[] = input.verdict === null ? kept : [...kept, { ...input, at: now.toISOString() } as Label];
	const next: Labels = { schema: LABELS, evalId: saved?.evalId ?? ev.id, labels };
	const file = join(dir, LABELS_FILE);
	// A random name, created only if it does not exist: a link planted at the name cannot send the write elsewhere.
	const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(next, null, '\t')}\n`, { flag: 'wx' });
	renameSync(temporary, file);
	return next;
}

// The work queue of a person: the runs to label, in order (eval-runner/agreement.ts --pick). It sits in the folder that
// was picked, an eval or a campaign. `eval`: the folder of the eval, relative to the queue folder ('' for the folder
// itself). `stratum`: "disagreement" when two graders give a different verdict on the run, else "random".
export type Stratum = 'disagreement' | 'random';
export type QueueEntry = { eval: string; run: string; stratum: Stratum };
// `excluded`: the count of runs left out, by reason. `truncated`: the disagreements left out because n is too small.
export type LabelQueue = { schema: typeof LABEL_QUEUE; createdAt: string; seed: number; n: number; excluded: Record<string, number>; truncated: number; runs: QueueEntry[] };

const plainPath = z.string({ error: 'required string' }).refine((path) => path === '' || path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[\\\u0000]/.test(part)), 'required relative path of plain names');
const queueSchema = z.strictObject({
	schema: z.literal(LABEL_QUEUE, { error: `required "${LABEL_QUEUE}"` }),
	createdAt: z.string({ error: 'required string' }),
	seed: z.number({ error: 'required integer' }).int('required integer'),
	n: z.number({ error: 'required integer' }).int('required integer').min(1, 'required integer >= 1'),
	excluded: z.record(z.string(), z.number().int().min(0), { error: 'required object of counts' }),
	truncated: z.number({ error: 'required integer' }).int('required integer').min(0, 'required integer >= 0'),
	runs: z.array(z.strictObject({ eval: plainPath, run: id, stratum: z.enum(['disagreement', 'random'], { error: 'required "disagreement" or "random"' }) }), { error: 'required array' })
});

// No file: no queue.
export function readQueue(dir: string): LabelQueue | undefined {
	const file = join(dir, QUEUE_FILE);
	if (!existsSync(file)) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		throw new Error(`${file}: not valid JSON`);
	}
	return parseOrThrow(queueSchema, raw, QUEUE_FILE) as LabelQueue;
}

// Writes label-queue.json through a temporary file and a rename, as saveLabel does.
export function writeQueue(dir: string, queue: LabelQueue): string {
	const file = join(dir, QUEUE_FILE);
	const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(queue, null, '\t')}\n`, { flag: 'wx' });
	renameSync(temporary, file);
	return file;
}
