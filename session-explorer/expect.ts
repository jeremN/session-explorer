// Trajectory expectations: rules on the steps of one session, each with a verdict pass, fail or unknown and a reason of
// one line. Pure, no file access. Design: docs/superpowers/specs/2026-12-08-trajectory-expectations-design.md.
// An expectation is a measure next to the acceptance check, never a gate.
import { matchesGlob } from 'node:path';

import type { Unknown } from '../readers/reader.ts';
import { STEP_ORDER } from './behavior.ts';
import type { Step, StepClass } from './behavior.ts';

// The metrics that a `count` rule can name: the behavior counts, then the metrics of an eval run. A real session has
// the behavior counts only, so a rule on a run metric gives unknown there.
export const COUNT_METRICS = [
	'toolCalls', 'explore', 'edits', 'testRuns', 'testFailures', 'redGreenCycles', 'typeChecks', 'lintRuns', 'lintOnlyAtEnd', 'rereads', 'reruns', 'toolErrors', 'firstContextTokens',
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

const KINDS = ['count', 'after', 'before', 'skill', 'edits', 'brain'] as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// Throws an Error whose message starts with the location of the field (`at`). The caller turns it into its own error.
export function parseExpectations(raw: unknown, at: string): ExpectationEntry[] {
	const fail = (where: string, message: string): never => {
		throw new Error(`${where}: ${message}`);
	};
	if (!Array.isArray(raw)) fail(at, 'must be an array');
	const names = new Set<string>();
	return (raw as unknown[]).map((entry, index) => {
		const here = `${at}[${index}]`;
		if (!isObject(entry)) fail(here, 'must be an object');
		const rule = entry as Record<string, unknown>;
		if (typeof rule.name !== 'string' || !rule.name.trim()) fail(`${here}.name`, 'must be a non-empty string');
		const name = rule.name as string;
		if (names.has(name)) fail(`${here}.name`, `"${name}" is already in the list`);
		names.add(name);
		const kinds = KINDS.filter((kind) => kind in rule);
		if (rule.off !== undefined) {
			if (rule.off !== true) fail(`${here}.off`, 'must be true');
			if (kinds.length || Object.keys(rule).some((key) => key !== 'name' && key !== 'off')) fail(here, 'a rule with off has only a name');
			return { name, off: true as const };
		}
		if (kinds.length !== 1) fail(here, `must have one kind of ${KINDS.join(', ')}`);
		const kind = kinds[0];
		const allowed: Record<(typeof KINDS)[number], string[]> = { count: ['min', 'max'], after: ['last'], before: ['first'], skill: ['min'], edits: [], brain: [] };
		for (const key of Object.keys(rule)) {
			if (key !== 'name' && key !== 'projects' && key !== kind && !allowed[kind].includes(key)) fail(`${here}.${key}`, `not a field of ${kind === 'after' || kind === 'edits' ? 'an' : 'a'} ${kind} rule`);
		}
		let projects: string | undefined;
		if (rule.projects !== undefined) {
			if (typeof rule.projects !== 'string') fail(`${here}.projects`, 'must be a regular expression');
			try {
				new RegExp(rule.projects as string);
			} catch {
				fail(`${here}.projects`, 'is not a valid regular expression');
			}
			projects = rule.projects as string;
		}
		const base: Base = projects === undefined ? { name } : { name, projects };
		const stepClass = (key: string): StepClass => {
			const value = rule[key];
			if (typeof value !== 'string' || !(STEP_ORDER as readonly string[]).includes(value)) fail(`${here}.${key}`, `must be a step class: ${STEP_ORDER.join(', ')}`);
			return value as StepClass;
		};
		const bound = (key: string): number | undefined => {
			const value = rule[key];
			if (value === undefined) return undefined;
			if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(`${here}.${key}`, 'must be a number of 0 or more');
			return value as number;
		};
		const globs = (value: unknown, key: string): string[] | undefined => {
			if (value === undefined) return undefined;
			if (!Array.isArray(value) || !value.length || value.some((glob) => typeof glob !== 'string' || !glob)) fail(`${here}.edits.${key}`, 'must be a non-empty array of globs');
			return value as string[];
		};
		switch (kind) {
			case 'count': {
				if (typeof rule.count !== 'string' || !(COUNT_METRICS as readonly string[]).includes(rule.count)) fail(`${here}.count`, `must be a metric: ${COUNT_METRICS.join(', ')}`);
				const min = bound('min');
				const max = bound('max');
				if (min === undefined && max === undefined) fail(here, 'a count rule needs min, max or both');
				if (min !== undefined && max !== undefined && min > max) fail(here, 'min is above max');
				return { ...base, kind, metric: rule.count as string, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
			}
			case 'after':
				return { ...base, kind, step: stepClass('after'), last: stepClass('last') };
			case 'before':
				return { ...base, kind, step: stepClass('before'), first: stepClass('first') };
			case 'skill': {
				if (typeof rule.skill !== 'string' || !rule.skill) fail(`${here}.skill`, 'must be a skill name');
				const min = bound('min') ?? 1;
				if (min < 1) fail(`${here}.min`, 'must be 1 or more');
				return { ...base, kind, skill: rule.skill as string, min };
			}
			case 'edits': {
				if (!isObject(rule.edits)) fail(`${here}.edits`, 'must be an object with only, never or both');
				const edits = rule.edits as Record<string, unknown>;
				for (const key of Object.keys(edits)) if (key !== 'only' && key !== 'never') fail(`${here}.edits.${key}`, 'not a field of an edits rule');
				const only = globs(edits.only, 'only');
				const never = globs(edits.never, 'never');
				if (!only && !never) fail(`${here}.edits`, 'needs only, never or both');
				return { ...base, kind, ...(only ? { only } : {}), ...(never ? { never } : {}) };
			}
			case 'brain':
				if (!(BRAIN as readonly unknown[]).includes(rule.brain)) fail(`${here}.brain`, `must be one of ${BRAIN.join(', ')}`);
				return { ...base, kind, verdict: rule.brain as Brain };
		}
	});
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
