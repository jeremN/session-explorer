// Small checks on values parsed from JSON: transcripts, specs, configs. One copy for the whole repo.

// A plain object: not null, not an array.
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The value if it is a string, else ''.
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

// The value if it is a finite number, else 0.
export const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
