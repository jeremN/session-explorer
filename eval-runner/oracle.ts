// Checks a task before any agent runs: the acceptance check must fail at the base and pass with the reference solution
// (spec.task.oracle, a patch at the base). A check that passes at the base measures nothing. A check that fails with the
// solution is broken. Either one wastes the budget of every run. No agent, no model call: the cost is the check only.
// Usage: node eval-runner/oracle.ts <spec.json> [--docker P]
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { checkImage } from './check-container.ts';
import { checkName, runCheck } from './check.ts';
import { setupFiles } from './command.ts';
import { realExec } from './exec.ts';
import type { Exec } from './exec.ts';
import { resolveBase } from './git.ts';
import { loadSpec } from './spec.ts';
import type { Spec } from './spec.ts';
import type { RunRecord } from './stats.ts';
import { rebuildRun, removeWorkspace } from './workspace.ts';

const USAGE = 'Usage: node eval-runner/oracle.ts <spec.json> [--docker P]\n  Runs the acceptance check at the base (it must fail) and with spec.task.oracle (it must pass). It runs no agent.';

type Acceptance = NonNullable<RunRecord['acceptance']>;
export type Side = 'base' | 'oracle';
// `ok`: the check gave the expected verdict. `infra`: the check failed for a reason outside the code, so no verdict.
export type OracleResult = { side: Side; ok: boolean; acceptance: Acceptance };

// One clone at the base with the setup of the task, then the patch (empty at the base), the hidden tests and the check.
async function checkSide(exec: Exec, spec: Spec, baseSha: string, side: Side, logs: string, image?: { imageId: string; docker?: string }): Promise<OracleResult> {
	const clone = mkdtempSync(join(tmpdir(), 'eval-oracle-'));
	const gitDir = mkdtempSync(join(tmpdir(), 'eval-oracle-git-'));
	const runDir = join(logs, side);
	try {
		const patch = side === 'oracle' ? (spec.task.oracle as string) : join(logs, 'empty.patch');
		await rebuildRun(exec, { task: spec.task, baseSha, specDir: spec.dir, setup: setupFiles({ name: 'base' }), patch, dir: clone, gitDir, setupCommand: spec.task.container?.setup });
		mkdirSync(runDir, { recursive: true });
		// runCheck reads diff.patch of the run dir to name a changed manifest.
		copyFileSync(patch, join(runDir, 'diff.patch'));
		const acceptance = await runCheck(exec, spec.task, spec.dir, clone, runDir, image && { ...image, name: checkName('oracle', side) });
		const ok = !acceptance.infra && (side === 'base' ? !acceptance.passed : acceptance.passed);
		return { side, ok, acceptance };
	} finally {
		await removeWorkspace(clone);
		await removeWorkspace(gitDir);
	}
}

// The verdict of each side, base first. It stops after the base when the base check is an infra failure: the oracle
// check would hit the same problem.
export async function checkOracle(exec: Exec, spec: Spec, logs: string, docker?: string): Promise<OracleResult[]> {
	if (!spec.task.oracle) throw new Error('spec.task.oracle: not set. Give the path of a patch that solves the task at the base');
	if (!existsSync(spec.task.oracle)) throw new Error(`spec.task.oracle: cannot read ${spec.task.oracle}`);
	const baseSha = await resolveBase(exec, spec.task.repo, spec.task.base);
	let image: { imageId: string; docker?: string } | undefined;
	if (spec.task.container) {
		const found = await checkImage(exec, spec.task.container.image, docker);
		if ('problem' in found) throw new Error(found.problem);
		image = { imageId: found.id, docker };
	}
	writeFileSync(join(logs, 'empty.patch'), '');
	const base = await checkSide(exec, spec, baseSha, 'base', logs, image);
	if (base.acceptance.infra) return [base];
	return [base, await checkSide(exec, spec, baseSha, 'oracle', logs, image)];
}

const EXPECTED: Record<Side, string> = { base: 'fails at the base', oracle: 'passes with the oracle' };

export function lineOf({ side, ok, acceptance }: OracleResult): string {
	const tests = acceptance.tests ? ` ${acceptance.tests.passed}/${acceptance.tests.total} tests` : '';
	const got = acceptance.infra ? 'check failed (infra)' : acceptance.passed ? 'passed' : acceptance.timedOut ? 'timed out' : `failed (exit ${acceptance.exitCode})`;
	const verdict = acceptance.infra ? 'NO VERDICT' : ok ? 'OK' : 'WRONG';
	return `${verdict.padEnd(10)} the check ${EXPECTED[side]}: ${got}${tests}${acceptance.note ? ` (${acceptance.note})` : ''}`;
}

export async function main(argv: string[], exec: Exec = realExec, print = console.log): Promise<number> {
	let specPath: string | undefined;
	let docker: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (flag === '--docker') docker = argv[++index];
		else if (!flag.startsWith('-') && !specPath) specPath = flag;
		else {
			console.error(`${flag}: unknown option\n\n${USAGE}`);
			return 2;
		}
	}
	if (!specPath) {
		console.error(USAGE);
		return 2;
	}
	let spec: Spec;
	try {
		spec = loadSpec(resolve(specPath));
	} catch (error) {
		console.error(`${specPath}: ${(error as Error).message}`);
		return 2;
	}
	const logs = mkdtempSync(join(tmpdir(), 'eval-oracle-logs-'));
	let results: OracleResult[];
	try {
		results = await checkOracle(exec, spec, logs, docker);
	} catch (error) {
		console.error(`${specPath}: ${(error as Error).message}`);
		return 2;
	}
	for (const result of results) print(lineOf(result));
	print(`Logs: ${logs}`);
	// An infra failure proves nothing either way: the task is not shown to be sound.
	return results.length === 2 && results.every((result) => result.ok) ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
