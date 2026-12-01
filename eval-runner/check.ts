// The acceptance check of a run: the hidden tests enter the clone, then the acceptance command runs there. Used by the
// runner after the agent, and by recheck.ts on a saved diff. With task.container, the command runs in a container, in a
// new clone made from the diff: the agent leaves nothing else for it.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hardLink, runUntrusted } from './check-container.ts';
import { containerName } from './container.ts';
import type { Exec } from './exec.ts';
import type { Spec } from './spec.ts';
import type { RunRecord } from './stats.ts';
import { countTests, failedTests } from './testcount.ts';
import { collectDiff, placeHiddenTests, rebuildRun, removeWorkspace } from './workspace.ts';
import type { Setup } from './workspace.ts';

type Acceptance = NonNullable<RunRecord['acceptance']>;
// The container of one check: the image it runs, and its name.
export type CheckWhere = { imageId: string; name: string; docker?: string };

export const checkName = (evalId: string, runId: string) => containerName(evalId, `${runId}-check-${randomBytes(3).toString('hex')}`);

// A note goes to the terminal and to the viewer, and it can quote a path of the diff or the output of a command.
const plain = (note: string) => note.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 300);

const MANIFESTS = /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lock)$/;
// The first package manifest or lockfile that the patch changes.
export function changedManifest(patch: string): string | undefined {
	for (const line of patch.split('\n')) {
		const path = /^diff --git a\/[^\u0000-\u001f]+ b\/([^\u0000-\u001f]+)$/.exec(line)?.[1];
		if (path && MANIFESTS.test(path)) return path;
	}
	return undefined;
}

export async function runCheck(exec: Exec, task: Spec['task'], specDir: string, clone: string, runDir: string, where?: CheckWhere): Promise<Acceptance> {
	if (task.container && !where?.imageId) throw new Error('task.container needs the image id of its container: the check does not run on the host');
	// The hidden tests enter after the diff, so they never count as agent work.
	const hidden = task.hiddenTests;
	if (hidden) await placeHiddenTests(exec, { repo: task.repo, commit: hidden.commit, paths: hidden.paths, dir: clone });
	const started = Date.now();
	const check = await runUntrusted(exec, {
		command: task.acceptance.command,
		clone,
		env: { EVAL_SPEC_DIR: specDir },
		timeoutMs: task.acceptance.timeoutSec * 1000,
		passEnv: task.acceptance.passEnv,
		...(task.container ? { container: { spec: task.container, imageId: where!.imageId, name: where!.name, mounts: [specDir], docker: where!.docker } } : {})
	});
	writeFileSync(join(runDir, 'acceptance.log'), (check.stdout + check.stderr).slice(-64 * 1024));
	const tests = countTests(check.stdout + check.stderr);
	const durationMs = Date.now() - started;
	if (check.infra) return { exitCode: null, passed: false, timedOut: false, durationMs, infra: true, note: plain(check.infra) };
	// The check itself failed (a database that did not start, a port in use): the run says nothing about the agent.
	const infra = task.acceptance.infraExitCode !== undefined && check.code === task.acceptance.infraExitCode;
	const passed = check.code === 0 && !check.timedOut;
	const failed = passed || infra ? undefined : failedTests(check.stdout + check.stderr, task.acceptance.failedPattern);
	const manifest = task.container && !passed ? changedManifest(readFileSync(join(runDir, 'diff.patch'), 'utf8')) : undefined;
	// A wrong image fails like a wrong change: the package manager does not start, and no test runs.
	const untested = task.container && !passed && !infra && !check.timedOut && !check.note && !tests ? 'no test was counted: the image or the setup can be wrong, see acceptance.log' : undefined;
	const notes = [check.note, untested, manifest && `the diff changes ${manifest}, and the check has no network`].filter(Boolean);
	return { exitCode: check.code, passed, timedOut: check.timedOut, durationMs, ...(tests ? { tests } : {}), ...(failed ? { failed } : {}), ...(infra ? { infra } : {}), ...(notes.length ? { note: plain(notes.join('; ')) } : {}) };
}

export type Rebuild = { task: Spec['task']; baseSha: string; specDir: string; setup: Setup; patch: string; dir: string; gitDir: string; mirror?: string; saved: { files: number; added: number; deleted: number } };

// A new clone with the saved diff. It throws when the clone does not hold the change of the run, and when a file of the
// clone can be shared with the host.
export async function rebuildForCheck(exec: Exec, { saved, ...rebuild }: Rebuild) {
	const { task, dir, gitDir } = rebuild;
	const { setupSha, fileMode } = await rebuildRun(exec, { ...rebuild, setupCommand: task.container?.setup });
	// The diff.patch of a run has no binary content: in a recheck, a run whose diff counts differ is not the same change.
	const { patch: _patch, ...diff } = await collectDiff(exec, dir, setupSha, gitDir, fileMode);
	if (diff.files !== saved.files || diff.added !== saved.added || diff.deleted !== saved.deleted) throw new Error(`the applied diff (${JSON.stringify(diff)}) is not the diff of the run (${JSON.stringify(saved)})`);
	if (task.container) await refuseHardLinks(exec, dir);
}

export async function refuseHardLinks(exec: Exec, clone: string) {
	const linked = await hardLink(exec, clone);
	if (linked) throw new Error(`${linked} is a hard link: code in the container could change the other file. Make the setup copy or clone its files (pnpm: --package-import-method=clone-or-copy)`);
}

// The check of a run with task.container. A clone that cannot be made is an infra failure: it says nothing about the agent.
export async function containerCheck(exec: Exec, { runDir, where, ...rebuild }: Omit<Rebuild, 'dir' | 'gitDir'> & { runDir: string; where: CheckWhere }): Promise<Acceptance> {
	const started = Date.now();
	const dir = mkdtempSync(join(tmpdir(), 'eval-check-'));
	const gitDir = mkdtempSync(join(tmpdir(), 'eval-check-git-'));
	try {
		try {
			await rebuildForCheck(exec, { ...rebuild, dir, gitDir });
		} catch (error) {
			return { exitCode: null, passed: false, timedOut: false, durationMs: Date.now() - started, infra: true, note: plain((error as Error).message) };
		}
		return await runCheck(exec, rebuild.task, rebuild.specDir, dir, runDir, where);
	} finally {
		await removeWorkspace(dir);
		await removeWorkspace(gitDir);
	}
}
