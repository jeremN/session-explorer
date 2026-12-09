// Parse a value with a zod schema. A failure throws one error that names the field: `<at>.field[2]: message`.
import type { z } from 'zod';

export const pathOf = (at: string, path: readonly PropertyKey[]) => at + path.map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`)).join('');

// The first issue only, as the hand-written parsers did: the person fixes one field at a time.
export function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, at: string): T {
	const parsed = schema.safeParse(raw);
	if (parsed.success) return parsed.data;
	const issue = parsed.error.issues[0];
	// A key that the schema does not know: the error names the key.
	const path = issue.code === 'unrecognized_keys' ? [...issue.path, issue.keys[0]] : issue.path;
	throw new Error(`${pathOf(at, path)}: ${issue.message}`);
}
