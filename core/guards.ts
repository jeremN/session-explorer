// Small checks on values parsed from JSON: transcripts, specs, configs. One copy for the whole repo.

// A plain object: not null, not an array.
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The value if it is a string, else ''.
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

// The value if it is a finite number, else 0.
export const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

// A line of a transcript or of an agent file. It has no fixed format, so a field can be anything. Read a field with
// `text`, `count` or `isObject` before you trust it. This is the only `any` of the repository.
// biome-ignore lint/suspicious/noExplicitAny: transcript lines have no schema; this alias is the one allowed escape.
export type Line = Record<string, any>;
