// One way to run a process. Modules take an `Exec`, so a test can check the argv without a process.
import { spawn } from 'node:child_process';

import { Effect, Option } from 'effect';

// `cleanEnv`: the process gets HOST_ENV and the variables that `passEnv` names, and not the whole environment of the host.
export type ExecOptions = { cwd?: string; input?: string; env?: Record<string, string | undefined>; timeoutMs?: number; killGraceMs?: number; signal?: AbortSignal; cleanEnv?: boolean; passEnv?: string[] };
// `aborted`: the signal of the options stopped the process, or was already aborted so that no process started.
export type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean };
export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

// What code from an agent diff gets from the host: the basics, where the toolchains are, and the address of Docker. No
// name here holds a secret, and none makes a process load code.
export const HOST_ENV: readonly string[] = [
	...['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'CI'],
	...['NVM_DIR', 'PNPM_HOME', 'VOLTA_HOME', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'COREPACK_HOME', 'JAVA_HOME'],
	...['DOCKER_HOST', 'DOCKER_CONTEXT']
];
export function cleanEnvOf(passEnv: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	return Object.fromEntries([...HOST_ENV, ...passEnv].flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])));
}

const KILL_GRACE_MS = 10_000;
// After the SIGKILL, the wait for the process group and for the pipes stops at this limit.
const GROUP_WAIT_MS = 5_000;
const POLL_MS = 50;
// After a normal exit, the SIGTERM to the rest of the group gets this grace before the SIGKILL.
const EXIT_GRACE_MS = 1_000;

// The process groups that run now. A second Ctrl-C kills them all before the runner exits: they are detached, so they
// would outlive it.
const liveGroups = new Set<number>();
export function killLiveGroups() {
	for (const pid of liveGroups) {
		try {
			process.kill(-pid, 'SIGKILL');
		} catch {
			// Already gone.
		}
	}
}

// True while a process of the group exists, a zombie included.
function groupAlive(pid: number) {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

// Effect spike. The stop is one sequence: SIGTERM to the group, a grace, SIGKILL, a bounded wait. A timeout, an abort
// and a normal exit with a live descendant use it. The abort stays an AbortSignal, as in the rest of the runner.
const send = (pid: number, name: NodeJS.Signals) =>
	Effect.sync(() => {
		try {
			process.kill(-pid, name);
		} catch {
			// The group is gone.
		}
	});
// Waits until the group is gone, or until `deadline` (a Date.now() value).
const groupGone = (pid: number, deadline: number) =>
	Effect.gen(function* () {
		while (groupAlive(pid) && Date.now() < deadline) yield* Effect.sleep(POLL_MS);
	});
const aborted = (signal: AbortSignal | undefined) =>
	signal
		? Effect.callback<void>((resume) => {
				if (signal.aborted) return resume(Effect.void);
				const wake = () => resume(Effect.void);
				signal.addEventListener('abort', wake, { once: true });
				return Effect.sync(() => signal.removeEventListener('abort', wake));
			})
		: Effect.never;

export const execEffect = (command: string, args: string[], { cwd, input, env, timeoutMs, killGraceMs = KILL_GRACE_MS, signal, cleanEnv, passEnv }: ExecOptions = {}): Effect.Effect<ExecResult> =>
	Effect.gen(function* () {
		if (signal?.aborted) return { code: null, stdout: '', stderr: 'eval-runner: aborted before the start', timedOut: false, aborted: true };
		// No shell: the command and its arguments stay separate. The child leads its own process group, so a stop
		// reaches the processes that it started too.
		const child = spawn(command, args, { cwd, env: { ...(cleanEnv ? cleanEnvOf(passEnv) : process.env), ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
		const output = { stdout: '', stderr: '' };
		child.stdout.setEncoding('utf8').on('data', (chunk) => (output.stdout += chunk));
		child.stderr.setEncoding('utf8').on('data', (chunk) => (output.stderr += chunk));
		child.stdin.on('error', () => {});
		child.stdin.end(input ?? '');
		const closedPromise = new Promise<{ code: number | null; error?: string }>((done) => {
			child.on('error', (error) => done({ code: null, error: error.message }));
			child.on('close', (code) => done({ code }));
		});
		const closed = Effect.promise(() => closedPromise);
		const pid = child.pid;
		if (pid === undefined) {
			const end = yield* closed;
			return { code: end.code, stdout: output.stdout, stderr: output.stderr + (end.error ?? ''), timedOut: false };
		}

		const run = Effect.gen(function* () {
			const first = yield* Effect.race(
				closed.pipe(Effect.map((end) => ({ kind: 'closed' as const, end }))),
				Effect.race(
					timeoutMs === undefined ? Effect.never : Effect.sleep(timeoutMs).pipe(Effect.as({ kind: 'timeout' as const })),
					aborted(signal).pipe(Effect.as({ kind: 'aborted' as const }))
				)
			);
			if (first.kind === 'closed') {
				// After a normal exit, a descendant of the group must not change the clone after the diff. A
				// descendant in another session (setsid) stays out of reach.
				if (groupAlive(pid)) {
					yield* send(pid, 'SIGTERM');
					yield* groupGone(pid, Date.now() + EXIT_GRACE_MS);
					if (groupAlive(pid)) {
						yield* send(pid, 'SIGKILL');
						yield* groupGone(pid, Date.now() + GROUP_WAIT_MS);
					}
				}
				return { code: first.end.code, stdout: output.stdout, stderr: output.stderr + (first.end.error ?? ''), timedOut: false };
			}
			// A timeout or an abort: SIGTERM, the grace, SIGKILL, then the result waits for the whole group.
			yield* send(pid, 'SIGTERM');
			const graceEnd = Date.now() + killGraceMs;
			let end = Option.getOrUndefined(yield* Effect.timeoutOption(closed, killGraceMs));
			yield* groupGone(pid, graceEnd);
			let extra = '';
			const killedAt = Date.now();
			if (groupAlive(pid) || end === undefined) {
				// This SIGKILL also reaches a descendant that ignores SIGTERM.
				yield* send(pid, 'SIGKILL');
				end ??= Option.getOrUndefined(yield* Effect.timeoutOption(closed, GROUP_WAIT_MS));
				if (end === undefined) {
					// A descendant in another session can keep the pipes open, so close never comes. The result stops waiting.
					child.stdout.destroy();
					child.stderr.destroy();
					end = { code: child.exitCode };
					extra = '\neval-runner: a descendant kept the output open after the kill';
				}
				yield* groupGone(pid, killedAt + GROUP_WAIT_MS);
			}
			return { code: end.code, stdout: output.stdout, stderr: output.stderr + (end.error ?? '') + extra, timedOut: first.kind === 'timeout', ...(first.kind === 'aborted' ? { aborted: true } : {}) };
		});
		// The group is registered for the whole run, so a second Ctrl-C can kill it.
		return yield* Effect.acquireUseRelease(
			Effect.sync(() => liveGroups.add(pid)),
			() => run,
			() => Effect.sync(() => liveGroups.delete(pid))
		);
	});

export const realExec: Exec = (command, args, options) => Effect.runPromise(execEffect(command, args, options));
