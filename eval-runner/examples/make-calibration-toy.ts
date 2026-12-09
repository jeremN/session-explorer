// Builds the git repository of the calibration example: a copy of calibration/toy at one commit, in calibration/toy-repo
// (ignored by git). The cases of calibration/calibration.json are patches at that commit. Run it again to start over.
// Usage: node eval-runner/examples/make-calibration-toy.ts [--dir DIR]
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

// A fixed author and date: the same files give the same commit on every machine.
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'calibration', GIT_AUTHOR_EMAIL: 'calibration@localhost', GIT_COMMITTER_NAME: 'calibration', GIT_COMMITTER_EMAIL: 'calibration@localhost', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

export function makeToy(dir: string) {
	rmSync(dir, { recursive: true, force: true });
	cpSync(join(import.meta.dirname, 'calibration', 'toy'), dir, { recursive: true });
	const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: ENV, stdio: 'pipe' });
	git('init', '-q', '-b', 'main');
	git('add', '-A');
	git('commit', '-q', '-m', 'shelf: the base of the calibration');
	return dir;
}

if (import.meta.main) {
	const at = process.argv.indexOf('--dir');
	const dir = at > 0 ? resolve(process.argv[at + 1] ?? '') : join(import.meta.dirname, 'calibration', 'toy-repo');
	console.log(`Toy repository: ${makeToy(dir)}`);
}
