// Reads a file line by line, in chunks. A session file can be larger than the longest string that Node can hold
// (about 512 MiB): a read of the whole file as one string throws on it.
import { closeSync, openSync, readSync } from 'node:fs';

const NEWLINE = 10;

// Gives the same lines as `readFileSync(path, 'utf8').split('\n')`. A newline byte is never part of a character of
// several bytes, so a cut at a newline keeps each character whole.
export function* fileLines(path: string, chunkSize = 1024 * 1024): Generator<string> {
	const file = openSync(path, 'r');
	try {
		const chunk = Buffer.alloc(chunkSize);
		let rest: Buffer[] = [];
		for (;;) {
			const read = readSync(file, chunk, 0, chunkSize, null);
			if (read === 0) break;
			let start = 0;
			for (let end = chunk.indexOf(NEWLINE, 0); end !== -1 && end < read; end = chunk.indexOf(NEWLINE, start)) {
				rest.push(chunk.subarray(start, end));
				yield Buffer.concat(rest).toString('utf8');
				rest = [];
				start = end + 1;
			}
			if (start < read) rest.push(Buffer.from(chunk.subarray(start, read)));
		}
		yield Buffer.concat(rest).toString('utf8');
	} finally {
		closeSync(file);
	}
}
