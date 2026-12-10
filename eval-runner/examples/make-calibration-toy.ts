// Builds the git repository of a calibration example: a copy of <set>/toy at one commit, in <set>/toy-repo (ignored by
// git). The cases of <set>/calibration.json are patches at that commit. Run it again to start over.
// Usage: node eval-runner/examples/make-calibration-toy.ts [--set calibration|calibration-hard] [--dir DIR]
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

// A fixed author and date: the same files give the same commit on every machine.
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'calibration', GIT_AUTHOR_EMAIL: 'calibration@localhost', GIT_COMMITTER_NAME: 'calibration', GIT_COMMITTER_EMAIL: 'calibration@localhost', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

// The commit message of each set. A new message gives a new base commit, so keep the old ones.
const SETS: Record<string, string> = {
	calibration: 'shelf: the base of the calibration',
	'calibration-hard': 'ledger: the base of the calibration'
};

export function makeToy(dir: string, set = 'calibration') {
	const message = SETS[set];
	if (!message) throw new Error(`unknown calibration set ${set}: use ${Object.keys(SETS).join(' or ')}`);
	rmSync(dir, { recursive: true, force: true });
	cpSync(join(import.meta.dirname, set, 'toy'), dir, { recursive: true });
	const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: ENV, stdio: 'pipe' });
	git('init', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-q', '-m', message);
	return dir;
}

if (import.meta.main) {
	const option = (name: string) => {
		const at = process.argv.indexOf(name);
		return at > 0 ? (process.argv[at + 1] ?? '') : undefined;
	};
	const set = option('--set') ?? 'calibration';
	const dir = option('--dir');
	console.log(`Toy repository: ${makeToy(dir === undefined ? join(import.meta.dirname, set, 'toy-repo') : resolve(dir), set)}`);
}
