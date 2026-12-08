// Spike: parseExpectations with zod 4. Same output as session-explorer/expect.ts.
import { z } from 'zod';

import { STEP_ORDER } from '../session-explorer/behavior.ts';
import { COUNT_METRICS } from '../session-explorer/expect.ts';
import type { ExpectationEntry } from '../session-explorer/expect.ts';

const step = z.enum(STEP_ORDER as unknown as [string, ...string[]]);
const bound = z.number().finite().min(0);
const regex = z.string().refine((value) => {
	try {
		new RegExp(value);
		return true;
	} catch {
		return false;
	}
}, 'is not a valid regular expression');
const base = { name: z.string().trim().min(1), projects: regex.optional() };
const globs = z.array(z.string().min(1)).min(1);

const VARIANTS = [
	z.strictObject({ name: base.name, off: z.literal(true) }),
	z.strictObject({ ...base, count: z.enum(COUNT_METRICS), min: bound.optional(), max: bound.optional() }).refine((r) => r.min !== undefined || r.max !== undefined, 'a count rule needs min, max or both').refine((r) => r.min === undefined || r.max === undefined || r.min <= r.max, 'min is above max'),
	z.strictObject({ ...base, after: step, last: step }),
	z.strictObject({ ...base, before: step, first: step }),
	z.strictObject({ ...base, skill: z.string().min(1), min: z.number().finite().min(1).default(1) }),
	z.strictObject({ ...base, edits: z.strictObject({ only: globs.optional(), never: globs.optional() }).refine((e) => e.only || e.never, 'needs only, never or both') }),
	z.strictObject({ ...base, brain: z.enum(['before', 'after', 'never']) })
] as const;
const KINDS = ['off', 'count', 'after', 'before', 'skill', 'edits', 'brain'] as const;
// The kind of a rule is the key that it has: the variant is chosen by hand, then validated.
const rule = z.unknown().transform((value, context) => {
	const kinds = typeof value === 'object' && value !== null ? KINDS.filter((kind) => kind in value) : [];
	if (kinds.length !== 1) {
		context.addIssue({ code: 'custom', message: `must have one kind of ${KINDS.slice(1).join(', ')}${kinds.includes('off') ? ', or off alone' : ''}` });
		return z.NEVER;
	}
	const parsed = VARIANTS[KINDS.indexOf(kinds[0])].safeParse(value);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) context.addIssue({ ...issue, code: 'custom', path: issue.path, message: issue.message });
		return z.NEVER;
	}
	return parsed.data as z.infer<(typeof VARIANTS)[number]>;
});

const list = z.array(rule).superRefine((rules, context) => {
	const seen = new Set<string>();
	rules.forEach((r, index) => {
		if (seen.has(r.name)) context.addIssue({ code: 'custom', path: [index, 'name'], message: `"${r.name}" is already in the list` });
		seen.add(r.name);
	});
});

// The shape that expect.ts returns: a `kind` field, `metric`, `step` and `verdict`.
function toEntry(r: z.infer<typeof rule>): ExpectationEntry {
	const { name, projects } = r as { name: string; projects?: string };
	const head = projects === undefined ? { name } : { name, projects };
	if ('off' in r) return { name, off: true };
	if ('count' in r) return { ...head, kind: 'count', metric: r.count, ...(r.min === undefined ? {} : { min: r.min }), ...(r.max === undefined ? {} : { max: r.max }) };
	if ('after' in r) return { ...head, kind: 'after', step: r.after as never, last: r.last as never };
	if ('before' in r) return { ...head, kind: 'before', step: r.before as never, first: r.first as never };
	if ('skill' in r) return { ...head, kind: 'skill', skill: r.skill, min: r.min };
	if ('edits' in r) return { ...head, kind: 'edits', ...(r.edits.only ? { only: r.edits.only } : {}), ...(r.edits.never ? { never: r.edits.never } : {}) };
	return { ...head, kind: 'brain', verdict: r.brain };
}

const pathOf = (at: string, path: PropertyKey[]) => at + path.map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`)).join('');

export function parseExpectationsZod(raw: unknown, at: string): ExpectationEntry[] {
	const parsed = list.safeParse(raw);
	if (parsed.success) return parsed.data.map(toEntry);
	const issue = parsed.error.issues[0];
	throw new Error(`${pathOf(at, issue.path)}: ${issue.message}`);
}
