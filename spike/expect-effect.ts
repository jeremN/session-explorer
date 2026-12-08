// Spike: parseExpectations with Effect Schema (effect 4.1.5). Same output as session-explorer/expect.ts.
import { Exit, Schema, SchemaIssue } from 'effect';

import { STEP_ORDER } from '../session-explorer/behavior.ts';
import { COUNT_METRICS } from '../session-explorer/expect.ts';
import type { ExpectationEntry } from '../session-explorer/expect.ts';

const message = (text: string) => ({ message: text });
const step = Schema.Literals(STEP_ORDER);
const bound = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0, message('must be a number of 0 or more')));
const regex = Schema.String.check(
	Schema.makeFilter((value: string) => {
		try {
			new RegExp(value);
			return true;
		} catch {
			return 'is not a valid regular expression';
		}
	})
);
const name = Schema.String.check(Schema.isNonEmpty(message('must be a non-empty string')));
const base = { name, projects: Schema.optionalKey(regex) };
const globs = Schema.Array(Schema.String.check(Schema.isNonEmpty())).check(Schema.isNonEmpty(message('must be a non-empty array of globs')));

const VARIANTS = [
	Schema.Struct({ name, off: Schema.Literal(true) }),
	Schema.Struct({ ...base, count: Schema.Literals(COUNT_METRICS), min: Schema.optionalKey(bound), max: Schema.optionalKey(bound) }).check(
		Schema.makeFilter((r) => (r.min === undefined && r.max === undefined ? 'a count rule needs min, max or both' : r.min !== undefined && r.max !== undefined && r.min > r.max ? 'min is above max' : true))
	),
	Schema.Struct({ ...base, after: step, last: step }),
	Schema.Struct({ ...base, before: step, first: step }),
	Schema.Struct({ ...base, skill: name, min: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))) }),
	Schema.Struct({ ...base, edits: Schema.Struct({ only: Schema.optionalKey(globs), never: Schema.optionalKey(globs) }).check(Schema.makeFilter((e) => (e.only || e.never ? true : 'needs only, never or both'))) }),
	Schema.Struct({ ...base, brain: Schema.Literals(['before', 'after', 'never']) })
] as const;
const rule = Schema.Union(VARIANTS);
const KINDS = ['off', 'count', 'after', 'before', 'skill', 'edits', 'brain'] as const;
const decodeOne = VARIANTS.map((variant) => Schema.decodeUnknownExit(variant as never, { onExcessProperty: 'error' }));

const list = Schema.Array(Schema.Unknown).check(
	Schema.makeFilter((rules) => {
		const seen = new Set<string>();
		for (const r of rules as Array<{ name: string }>) {
			if (seen.has(r.name)) return `"${r.name}" is already in the list`;
			seen.add(r.name);
		}
		return true;
	})
);

const decode = Schema.decodeUnknownExit(list, { onExcessProperty: 'error' });
const format = SchemaIssue.makeFormatterStandardSchemaV1();

function toEntry(r: Schema.Schema.Type<typeof rule>): ExpectationEntry {
	const head = 'projects' in r && r.projects !== undefined ? { name: r.name, projects: r.projects } : { name: r.name };
	if ('off' in r) return { name: r.name, off: true };
	if ('count' in r) return { ...head, kind: 'count', metric: r.count, ...(r.min === undefined ? {} : { min: r.min }), ...(r.max === undefined ? {} : { max: r.max }) };
	if ('after' in r) return { ...head, kind: 'after', step: r.after, last: r.last };
	if ('before' in r) return { ...head, kind: 'before', step: r.before, first: r.first };
	if ('skill' in r) return { ...head, kind: 'skill', skill: r.skill, min: r.min ?? 1 };
	if ('edits' in r) return { ...head, kind: 'edits', ...(r.edits.only ? { only: [...r.edits.only] } : {}), ...(r.edits.never ? { never: [...r.edits.never] } : {}) };
	return { ...head, kind: 'brain', verdict: r.brain };
}

const pathOf = (at: string, path: ReadonlyArray<PropertyKey | { key: PropertyKey }> = []) =>
	at + path.map((part) => (typeof part === 'object' ? part.key : part)).map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`)).join('');

const firstIssue = (exit: Exit.Exit<unknown, Schema.SchemaError>) => {
	if (Exit.isSuccess(exit)) return undefined;
	const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail') as { error: Schema.SchemaError } | undefined;
	return failure ? format(failure.error.issue).issues[0] : { path: [], message: 'invalid' };
};

// The kind of a rule is the key that it has: the variant is chosen by hand, then validated.
export function parseExpectationsEffect(raw: unknown, at: string): ExpectationEntry[] {
	const fail = (where: string, issue: { path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>; message: string }): never => {
		throw new Error(`${pathOf(where, issue.path)}: ${issue.message}`);
	};
	const items = Schema.decodeUnknownExit(Schema.Array(Schema.Unknown))(raw);
	const arrayIssue = firstIssue(items);
	if (arrayIssue || !Exit.isSuccess(items)) return fail(at, arrayIssue ?? { message: 'invalid' });
	const rules = items.value.map((value, index) => {
		const here = `${at}[${index}]`;
		const kinds = typeof value === 'object' && value !== null ? KINDS.filter((kind) => kind in value) : [];
		if (kinds.length !== 1) fail(here, { message: `must have one kind of ${KINDS.slice(1).join(', ')}${kinds.includes('off') ? ', or off alone' : ''}` });
		const exit = decodeOne[KINDS.indexOf(kinds[0])](value);
		const issue = firstIssue(exit);
		if (issue || !Exit.isSuccess(exit)) return fail(here, issue ?? { message: 'invalid' });
		return exit.value as Schema.Schema.Type<typeof rule>;
	});
	const duplicate = firstIssue(decode(rules));
	if (duplicate) fail(at, duplicate);
	return rules.map(toEntry);
}
