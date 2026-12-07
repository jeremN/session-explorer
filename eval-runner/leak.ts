// A secret that a run wrote into its results: the login token of a Claude container run. The runner looks for its value
// only, never prints it, and replaces it with `[redacted]`. The files are compared as bytes: a patch can hold binary content.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const REDACTED = '[redacted]';

export function redactBytes(data: Buffer, secret: string): Buffer | undefined {
	const needle = Buffer.from(secret);
	if (data.indexOf(needle) < 0) return undefined;
	const parts: Buffer[] = [];
	let from = 0;
	for (let at = data.indexOf(needle); at >= 0; at = data.indexOf(needle, from)) {
		parts.push(data.subarray(from, at), Buffer.from(REDACTED));
		from = at + needle.length;
	}
	parts.push(data.subarray(from));
	return Buffer.concat(parts);
}

export const redactText = (text: string, secret: string) => text.split(secret).join(REDACTED);

// Redacts the file, or each file of the folder. Returns the paths, relative to `root`, that held the secret.
export function redactFiles(path: string, secret: string, root = path): string[] {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat) return [];
	if (stat.isDirectory()) return readdirSync(path).flatMap((name) => redactFiles(join(path, name), secret, root));
	if (!stat.isFile()) return [];
	const clean = redactBytes(readFileSync(path), secret);
	if (!clean) return [];
	writeFileSync(path, clean);
	return [relative(root, path) || path];
}
