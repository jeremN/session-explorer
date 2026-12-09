// Trajectory expectations: rules on the steps of one session, each with a verdict pass, fail or unknown and a reason of
// one line. Pure, no file access. Design: docs/superpowers/specs/2026-12-08-trajectory-expectations-design.md.
// An expectation is a measure next to the acceptance check, never a gate.
import { matchesGlob } from 'node:path';

import type { Unknown } from '../readers/reader.ts';
import { STEP_ORDER } from './behavior.ts';
import type { Step, StepClass } from './behavior.ts';
import { z } from 'zod';

import { isObject } from '../core/guards.ts';
import { parseOrThrow } from '../core/zod.ts';

// The metrics that a `count` rule can name: the behavior counts, then the metrics of an eval run. A real session has
// the behavior counts only, so a rule on a run metric gives unknown there.
export const COUNT_METRICS = [
	'toolCalls', 'explore', 'edits', 'testRuns', 'testFailures', 'redGreenCycles', 'typeChecks', 'lintRuns', 'lintOnlyAtEnd', 'redAfterGreen', 'rereads', 'reruns', 'toolErrors', 'firstContextTokens',
	'cost', 'billedTokens', 'cacheReadShare', 'errors', 'denials', 'outages', 'verified', 'failed', 'loops', 'retries', 'subagentCost', 'skillLoads'
] as const;
// What a hidden part of the session makes a minimum (readers/reader.ts). `requests`: the tokens and the cost. `commands`:
// the calls, the errors and the checks, so every other count.
const REQUEST_METRICS = new Set<string>(['cost', 'billedTokens', 'cacheReadShare', 'subagentCost', 'firstContextTokens']);
const BRAIN = ['before', 'after', 'never'] as const;
type Brain = (typeof BRAIN)[number];

// `projects`: a regular expression on the project of a real session (config file only). `off`: removes the rule of
// that name that an earlier list gave.
type Base = { name: string; projects?: string };
export type Expectation = Base &
	(
		| { kind: 'count'; metric: string; min?: number; max?: number }
		| { kind: 'after'; step: StepClass; last: StepClass }
		| { kind: 'before'; step: StepClass; first: StepClass }
		| { kind: 'skill'; skill: string; min: number }
		| { kind: 'edits'; only?: string[]; never?: string[] }
		| { kind: 'commands'; never: string[] }
		| { kind: 'brain'; verdict: Brain }
	);
export type ExpectationEntry = Expectation | { name: string; off: true };
// A rule as a person writes it, after parseExpectations accepted it. A spec and eval.json keep this shape, so a saved
// spec validates again.
export type RawExpectation = Record<string, unknown>;
// `origin`: the list that gave the rule. `file`: the config file. `spec`: the spec. `config`: a config of the spec.
export type Origin = 'file' | 'spec' | 'config';
export type ResolvedExpectation = Expectation & { origin: Origin };

// null: unknown. A rule that does not apply to a session gives no verdict: see checkExpectations.
export type Verdict = { pass: boolean | null; reason: string };
export type TrajectoryInput = {
	steps: Step[];
	// The behavior counts, plus the run metrics for an eval run. An absent metric gives unknown.
	metrics: Record<string, number | undefined>;
	skills: Record<string, number>;
	// `complete`: false when a shell command edited files, so the list is a minimum.
	edited: { files: string[]; complete: boolean };
	// The tracer verdict of each task that edited.
	brain: Brain[];
	unknown: Unknown[];
};

const KINDS = ['count', 'after', 'before', 'skill', 'edits', 'commands', 'brain'] as const;

// Throws an Error whose message starts with the location of the field (`at`). The caller turns it into its own error.
// The schema of one rule, by kind. A rule names its kind by the key that it has (`count`, `after`, ...), so the kind is
// chosen first, then the schema of that kind checks the rule. Each message names what the field must be.
const article = (kind: string) => (kind === 'after' || kind === 'edits' ? 'an' : 'a');
const isRegExp = (source: string) => {
	try {
		new RegExp(source);
		return true;
	} catch {
		return false;
	}
};
const ruleObject = <Shape extends z.ZodRawShape>(kind: string, shape: Shape) => z.strictObject(shape, { error: (issue) => (issue.code === 'unrecognized_keys' ? `not a field of ${article(kind)} ${kind} rule` : 'must be an object') });
const nameField = z.string({ error: 'must be a non-empty string' }).refine((name) => name.trim() !== '', 'must be a non-empty string');
const projectsField = z.string({ error: 'must be a regular expression' }).refine(isRegExp, 'is not a valid regular expression').optional();
const PATTERNS = 'must be a non-empty array of regular expressions';
const patternsField = z
	.array(z.unknown(), { error: PATTERNS })
	.refine((patterns) => patterns.length > 0 && patterns.every((pattern) => typeof pattern === 'string' && pattern !== ''), PATTERNS)
	.transform((patterns) => patterns as string[])
	.refine((patterns) => patterns.every(isRegExp), 'holds an invalid regular expression');
const boundField = z.number({ error: 'must be a number of 0 or more' }).min(0, 'must be a number of 0 or more');
const stepField = z.enum(STEP_ORDER, { error: `must be a step class: ${STEP_ORDER.join(', ')}` });
const GLOBS = 'must be a non-empty array of globs';
const globsField = z
	.array(z.unknown(), { error: GLOBS })
	.refine((globs) => globs.length > 0 && globs.every((glob) => typeof glob === 'string' && glob !== ''), GLOBS)
	.transform((globs) => globs as string[])
	.optional();
const base = { name: nameField, projects: projectsField };
const head = ({ name, projects }: { name: string; projects?: string }): Base => (projects === undefined ? { name } : { name, projects });

const RULES = {
	count: ruleObject('count', { ...base, count: z.enum(COUNT_METRICS, { error: `must be a metric: ${COUNT_METRICS.join(', ')}` }), min: boundField.optional(), max: boundField.optional() })
		.refine((rule) => rule.min !== undefined || rule.max !== undefined, 'a count rule needs min, max or both')
		.refine((rule) => rule.min === undefined || rule.max === undefined || rule.min <= rule.max, 'min is above max')
		.transform((rule): Expectation => ({ ...head(rule), kind: 'count', metric: rule.count, ...(rule.min === undefined ? {} : { min: rule.min }), ...(rule.max === undefined ? {} : { max: rule.max }) })),
	after: ruleObject('after', { ...base, after: stepField, last: stepField }).transform((rule): Expectation => ({ ...head(rule), kind: 'after', step: rule.after, last: rule.last })),
	before: ruleObject('before', { ...base, before: stepField, first: stepField }).transform((rule): Expectation => ({ ...head(rule), kind: 'before', step: rule.before, first: rule.first })),
	skill: ruleObject('skill', { ...base, skill: z.string({ error: 'must be a skill name' }).min(1, 'must be a skill name'), min: boundField.min(1, 'must be 1 or more').default(1) }).transform(
		(rule): Expectation => ({ ...head(rule), kind: 'skill', skill: rule.skill, min: rule.min })
	),
	edits: ruleObject('edits', {
		...base,
		edits: z
			.strictObject({ only: globsField, never: globsField }, { error: (issue) => (issue.code === 'unrecognized_keys' ? 'not a field of an edits rule' : 'must be an object with only, never or both') })
			.refine((edits) => edits.only !== undefined || edits.never !== undefined, 'needs only, never or both')
	}).transform((rule): Expectation => ({ ...head(rule), kind: 'edits', ...(rule.edits.only ? { only: rule.edits.only } : {}), ...(rule.edits.never ? { never: rule.edits.never } : {}) })),
	commands: ruleObject('commands', {
		...base,
		commands: z.strictObject({ never: patternsField }, { error: (issue) => (issue.code === 'unrecognized_keys' ? 'not a field of a commands rule' : 'must be an object with never') })
	}).transform((rule): Expectation => ({ ...head(rule), kind: 'commands', never: rule.commands.never })),
	brain: ruleObject('brain', { ...base, brain: z.enum(BRAIN, { error: `must be one of ${BRAIN.join(', ')}` }) }).transform((rule): Expectation => ({ ...head(rule), kind: 'brain', verdict: rule.brain }))
} satisfies Record<(typeof KINDS)[number], z.ZodType<Expectation>>;
const OFF = z.object({ name: nameField, off: z.literal(true, { error: 'must be true' }) });

const entrySchema = z.unknown().transform((value, context): ExpectationEntry => {
	// Copies the issues of the schema of the kind into this one: same paths, same messages.
	const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
		const parsed = schema.safeParse(input);
		if (parsed.success) return parsed.data;
		// An unknown key first: a field of another kind explains the errors on the others.
		const issues = [...parsed.error.issues].sort((x, y) => Number(y.code === 'unrecognized_keys') - Number(x.code === 'unrecognized_keys'));
		for (const issue of issues) context.addIssue({ code: 'custom', path: issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path, message: issue.message });
		return z.NEVER;
	};
	if (!isObject(value)) {
		context.addIssue({ code: 'custom', message: 'must be an object' });
		return z.NEVER;
	}
	// The name first: the other errors are easier to read with a name.
	const named = parse(z.object({ name: nameField }), value);
	if (named === z.NEVER) return z.NEVER;
	const { name } = named;
	if (value.off !== undefined) {
		const off = parse(OFF, value);
		if (off === z.NEVER) return z.NEVER;
		if (Object.keys(value).some((key) => key !== 'name' && key !== 'off')) {
			context.addIssue({ code: 'custom', message: 'a rule with off has only a name' });
			return z.NEVER;
		}
		return { name, off: true };
	}
	const kinds = KINDS.filter((kind) => kind in value);
	if (kinds.length !== 1) {
		context.addIssue({ code: 'custom', message: `must have one kind of ${KINDS.join(', ')}` });
		return z.NEVER;
	}
	return parse(RULES[kinds[0]], value);
});

const listSchema = z.array(entrySchema, { error: 'must be an array' }).superRefine((entries, context) => {
	const names = new Set<string>();
	entries.forEach((entry, index) => {
		if (names.has(entry.name)) context.addIssue({ code: 'custom', path: [index, 'name'], message: `"${entry.name}" is already in the list` });
		names.add(entry.name);
	});
});

export function parseExpectations(raw: unknown, at: string): ExpectationEntry[] {
	return parseOrThrow(listSchema, raw, at);
}

// The rules of a run, from the lists in order: a later rule replaces an earlier rule with the same name, and an off
// rule removes it. The order of the first appearance of each name stays.
export function resolveExpectations(lists: Array<{ origin: Origin; entries: ExpectationEntry[] }>): ResolvedExpectation[] {
	const rules = new Map<string, ResolvedExpectation>();
	for (const { origin, entries } of lists) {
		for (const entry of entries) {
			if ('off' in entry) rules.delete(entry.name);
			else rules.set(entry.name, { ...entry, origin });
		}
	}
	return [...rules.values()];
}

const has = (step: Step, name: StepClass) => step.classes.includes(name);
// A step with the key class always has the value class too.
const IMPLIED: Partial<Record<StepClass, StepClass>> = { 'test-failed': 'test' };
const position = (index: number) => index + 1;

function checkOne(input: TrajectoryInput, rule: Expectation): Verdict | undefined {
	const commandsUnknown = input.unknown.includes('commands');
	const requestsUnknown = input.unknown.includes('requests');
	const noCommands = { pass: null, reason: 'unknown, the reader does not know every command' };
	switch (rule.kind) {
		case 'count': {
			const value = input.metrics[rule.metric];
			if (value === undefined) return { pass: null, reason: `unknown, the session has no ${rule.metric}` };
			const range = rule.min !== undefined && rule.max !== undefined ? `${rule.min} to ${rule.max}` : rule.min !== undefined ? `min ${rule.min}` : `max ${rule.max}`;
			const pass = (rule.min === undefined || value >= rule.min) && (rule.max === undefined || value <= rule.max);
			// A count of a session that hides requests or commands is a minimum: it can prove a min, never a max.
			const partial = REQUEST_METRICS.has(rule.metric) ? requestsUnknown : commandsUnknown;
			if (partial && !(pass && rule.max === undefined)) return { pass: null, reason: `unknown, ${rule.metric} ${value} is a minimum (${range})` };
			return { pass, reason: `${pass ? 'pass' : 'fail'}, ${rule.metric} ${value} (${range})` };
		}
		case 'after': {
			if (commandsUnknown) return noCommands;
			const lastIndex = input.steps.findLastIndex((step) => has(step, rule.last));
			if (lastIndex < 0) return undefined;
			const after = input.steps.findLastIndex((step) => has(step, rule.step));
			// The last step itself counts when it also has the class: `sed -i … && pnpm test` edits, then tests. A failed test
			// always has the class test, so for `after: test, last: test-failed` only a later step counts.
			const pass = after > lastIndex || (after === lastIndex && IMPLIED[rule.last] !== rule.step);
			const total = input.steps.length;
			const seen = after < 0 ? `no ${rule.step} step` : `last ${rule.step} at step ${position(after)}`;
			return { pass, reason: `${pass ? 'pass' : 'fail'}, last ${rule.last} at step ${position(lastIndex)} of ${total}, ${seen}` };
		}
		case 'before': {
			if (commandsUnknown) return noCommands;
			const firstIndex = input.steps.findIndex((step) => has(step, rule.first));
			if (firstIndex < 0) return undefined;
			const before = input.steps.findIndex((step) => has(step, rule.step));
			const pass = before >= 0 && before < firstIndex;
			const seen = before < 0 ? `no ${rule.step} step` : `first ${rule.step} at step ${position(before)}`;
			return { pass, reason: `${pass ? 'pass' : 'fail'}, first ${rule.first} at step ${position(firstIndex)}, ${seen}` };
		}
		case 'skill': {
			const loads = input.skills[rule.skill] ?? 0;
			const pass = loads >= rule.min;
			// A load is a call: a session that hides calls can prove a load, never its absence.
			if (!pass && commandsUnknown) return { pass: null, reason: `unknown, ${rule.skill} loaded ${loads} times is a minimum (min ${rule.min})` };
			return { pass, reason: `${pass ? 'pass' : 'fail'}, ${rule.skill} loaded ${loads} times (min ${rule.min})` };
		}
		case 'edits': {
			const banned = rule.never ? input.edited.files.filter((file) => rule.never!.some((glob) => matchesGlob(file, glob))) : [];
			if (banned.length) return { pass: false, reason: `fail, edited ${banned.slice(0, 3).join(', ')}${banned.length > 3 ? ` and ${banned.length - 3} more` : ''}` };
			const outside = rule.only ? input.edited.files.filter((file) => !rule.only!.some((glob) => matchesGlob(file, glob))) : [];
			if (outside.length) return { pass: false, reason: `fail, edited ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ` and ${outside.length - 3} more` : ''} outside only` };
			// A shell edit or a hidden command can have touched a file that the list does not name.
			if (!input.edited.complete || commandsUnknown) return { pass: null, reason: 'unknown, a shell command edited files that the session does not name' };
			return { pass: true, reason: `pass, ${input.edited.files.length} edited files` };
		}
		case 'commands': {
			// The reason names the patterns, never the commands: a command can hold a path or a secret.
			const patterns = rule.never.map((source) => new RegExp(source));
			const commands = input.steps.flatMap((step) => (step.command === undefined ? [] : [step.command]));
			const hits = patterns.filter((pattern) => commands.some((command) => pattern.test(command)));
			const matching = commands.filter((command) => patterns.some((pattern) => pattern.test(command))).length;
			if (hits.length) return { pass: false, reason: `fail, ${matching} ${matching === 1 ? 'command matches' : 'commands match'} ${hits.map((pattern) => pattern.source).join(', ')}` };
			if (commandsUnknown) return noCommands;
			return { pass: true, reason: `pass, ${commands.length} commands, none matches` };
		}
		case 'brain': {
			if (commandsUnknown) return noCommands;
			if (!input.brain.length) return undefined;
			const matching = input.brain.filter((verdict) => verdict === rule.verdict).length;
			const pass = matching === input.brain.length;
			return { pass, reason: `${pass ? 'pass' : 'fail'}, ${matching} of ${input.brain.length} tasks ${rule.verdict}` };
		}
	}
}

// A rule that does not apply gives no verdict, so it is neither a pass nor unknown: an `after` or a `before` rule when
// the session has no step of the class `last` or `first`, a `brain` rule when no task edited. A hidden command can
// hide that step, so a session that hides commands gives unknown instead.
export function checkExpectations(input: TrajectoryInput, rules: Expectation[]): Record<string, Verdict> {
	return Object.fromEntries(rules.flatMap((rule) => {
		const verdict = checkOne(input, rule);
		return verdict ? [[rule.name, verdict]] : [];
	}));
}

// The rules that apply to a real session: a rule with `projects` applies only to the projects that match it.
export const rulesFor = <T extends Expectation>(rules: T[], project: string) => rules.filter((rule) => rule.projects === undefined || new RegExp(rule.projects).test(project));
