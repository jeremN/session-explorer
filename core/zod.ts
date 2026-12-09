// Parse a value with a zod schema. A failure throws one error that names the field: `<at>.field[2]: message`.
import { z } from 'zod';

export const pathOf = (at: string, path: readonly PropertyKey[]) => at + path.map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`)).join('');

// The path of an issue. A key that the schema does not know gets its own path.
const issuePath = (issue: z.core.$ZodIssue): PropertyKey[] => (issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path);

// An unknown key first: a field of another kind explains the errors on the other fields.
const firstIssue = (issues: readonly z.core.$ZodIssue[]) => issues.find((issue) => issue.code === 'unrecognized_keys') ?? issues[0];

// The first issue only, as the hand-written parsers did: the person fixes one field at a time. `error` makes the error,
// for example a SpecError with its exit code.
export function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, at: string, error: (message: string) => Error = (message) => new Error(message)): T {
	const parsed = schema.safeParse(raw);
	if (parsed.success) return parsed.data;
	const issue = firstIssue(parsed.error.issues);
	throw error(`${pathOf(at, issuePath(issue))}: ${issue.message}`);
}

// A value whose schema depends on the value, such as a rule that names its kind by a key. `choose` gives the schema, or
// the message of an error. The first issue of the chosen schema keeps its path and message.
export const dispatch = <T>(choose: (value: unknown) => z.ZodType<T> | string) =>
	z.unknown().transform((value, context): T => {
		const chosen = choose(value);
		if (typeof chosen === 'string') {
			context.addIssue({ code: 'custom', message: chosen });
			return z.NEVER;
		}
		const parsed = chosen.safeParse(value);
		if (parsed.success) return parsed.data;
		const issue = firstIssue(parsed.error.issues);
		context.addIssue({ code: 'custom', path: issuePath(issue), message: issue.message });
		return z.NEVER;
	});
