// The git settings of the runner, and the commit of the base of a task.
import type { Exec } from './exec.ts';

// No git auto maintenance: after a commit it runs in the background and rewrites .git while the runner copies it.
export const ENV = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'maintenance.auto', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'gc.auto', GIT_CONFIG_VALUE_1: '0' };

export async function resolveBase(exec: Exec, repo: string, base: string): Promise<string> {
	const result = await exec('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: repo, env: ENV });
	if (result.code !== 0) throw new Error(`spec.task.base: cannot resolve "${base}" in ${repo}`);
	return result.stdout.trim();
}
