// Runs a command on a clone that holds an agent diff: on the host with the minimal environment, or in a container of
// the image of the task (task.container). The container sees the clone at /work and a few read-only folders, at their
// own paths. It has no network, no capability and no variable of the host. There is no fallback to the host.
import { spawnSync } from 'node:child_process';

import { Effect } from 'effect';

import { HOME, SAFETY_FLAGS, WORK, dockerProblem, mountOf } from './container.ts';
import { killLiveGroups } from './exec.ts';
import type { Exec, ExecResult } from './exec.ts';
import type { CheckContainer } from './spec.ts';

const USER = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;

// The id of the image: part of the cache key, and what `docker run` gets. The runner never builds or pulls it.
export async function checkImage(exec: Exec, image: string, docker = 'docker'): Promise<{ id: string } | { problem: string }> {
	const found = await exec(docker, ['image', 'inspect', '--format', '{{.Id}}', image]);
	if (found.code === 0 && found.stdout.trim()) return { id: found.stdout.trim() };
	return { problem: (await dockerProblem(exec, docker)) ?? `The image ${image} is missing (task.container.image). The runner does not build or pull it: build it, then start again.` };
}

// The `docker run` argv. Every variable goes as `-e NAME` and the client reads its value from its own environment, so
// no value shows in the argv. HOME goes by value: by name it would change the home of the client.
export function checkArgs({ container, imageId, name, clone, user, command, mounts, env: extra }: { container: CheckContainer; imageId: string; name: string; clone: string; user: string; command: string; mounts: string[]; env: Record<string, string> }) {
	const env = { ...container.env, ...extra };
	const args = ['run', '--init', '--pull', 'never', '--name', name, '--network', 'none', '--user', user, ...SAFETY_FLAGS, '--read-only'];
	args.push('--memory', container.memory, '--memory-swap', container.memory, '--cpus', String(container.cpus));
	// Docker mounts a tmpfs with noexec, and a tool can run a binary from /tmp.
	for (const path of ['/tmp', HOME]) args.push('--tmpfs', `${path}:mode=1777,exec`);
	args.push(...mountOf(clone, WORK, false), ...[...new Set(mounts)].flatMap((path) => mountOf(path, path, true)), '-w', WORK);
	args.push('-e', `HOME=${HOME}`, ...Object.keys(env).sort().flatMap((key) => ['-e', key]));
	// An entrypoint of the image cannot change the command.
	args.push('--entrypoint', 'sh', imageId, '-c', command);
	return { args, env };
}

// A package manager can hard link a file of its store into the clone. Code in the container could then write to the
// store, and the host would run the changed file later. Returns the first such file.
export async function hardLink(exec: Exec, clone: string): Promise<string | undefined> {
	const found = await exec('find', [clone, '-type', 'f', '-links', '+1', '-print', '-quit']);
	const path = found.stdout.trim().split('\n')[0];
	if (path) return path;
	if (found.code !== 0) throw new Error(`the search for a hard link failed: ${found.stderr.trim().slice(0, 200)}`);
	return undefined;
}

// The containers that run now. A second Ctrl-C kills the clients at once and leaves their containers.
const live = new Set<{ name: string; docker: string }>();
export const liveContainers = (): ReadonlySet<{ name: string; docker: string }> => live;
const removeNow = ({ name, docker }: { name: string; docker: string }) => spawnSync(docker, ['rm', '--force', name], { stdio: 'ignore', timeout: 10_000 });
// A container that another module starts (a grader in the agent image): a signal removes it too. Returns its removal from the set.
export function trackContainer(name: string, docker: string): () => void {
	const entry = { name, docker };
	live.add(entry);
	return () => live.delete(entry);
}
// What a signal undoes besides the containers: a network, a private home with a login. Each step runs once, synchronously.
const cleanups = new Set<() => void>();
export function trackCleanup(step: () => void): () => void {
	cleanups.add(step);
	return () => cleanups.delete(step);
}

export function removeLiveContainers() {
	for (const entry of live) removeNow(entry);
}

// The processes run detached, so a Ctrl-C reaches the runner only. For the entry points that end at the first signal.
export function stopOnSignal() {
	const stop = () => {
		killLiveGroups();
		removeLiveContainers();
		for (const step of cleanups) {
			try {
				step();
			} catch {}
		}
		process.exit(130);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}

export type ContainerCall = { spec: CheckContainer; imageId: string; name: string; mounts: string[]; docker?: string };
// `infra`: Docker refused, so the result says nothing about the command.
export type UntrustedResult = ExecResult & { infra?: string; note?: string };

async function started(exec: Exec, docker: string, name: string) {
	const state = await exec(docker, ['inspect', '--format', '{{.State.StartedAt}}', name]);
	return state.code === 0 && state.stdout.trim() !== '' && !state.stdout.startsWith('0001-01-01');
}

// Effect spike: the container is a resource. The acquire registers it for a signal, the release removes it, whatever
// the result of the run.
export async function runUntrusted(exec: Exec, { command, clone, env, timeoutMs, passEnv, container }: { command: string; clone: string; env: Record<string, string>; timeoutMs: number; passEnv?: string[]; container?: ContainerCall }): Promise<UntrustedResult> {
	if (!container) return await exec('sh', ['-c', command], { cwd: clone, env, cleanEnv: true, passEnv, timeoutMs });
	const { spec, imageId, name, mounts, docker = 'docker' } = container;
	const call = checkArgs({ container: spec, imageId, name, clone, user: USER, command, mounts, env });
	const run = (): Effect.Effect<UntrustedResult> =>
		Effect.gen(function* () {
			const result = yield* Effect.promise(() => exec(docker, call.args, { env: call.env, timeoutMs }));
			if (result.timedOut || result.aborted) return result;
			// Docker ends with 125, or with 126 or 127 for an image without sh, but the command can exit with them too. Only
			// a container that never started is infra.
			if (result.code === null || ([125, 126, 127].includes(result.code) && !(yield* Effect.promise(() => started(exec, docker, name))))) return { ...result, infra: `docker run failed: ${result.stderr.trim().slice(-200)}` };
			if (result.code === 137) return { ...result, note: `killed, probably out of memory (limit ${spec.memory})` };
			return result;
		});
	// A killed client leaves its container running. The exec of an aborted campaign starts nothing more.
	const remove = (entry: { name: string; docker: string }) =>
		Effect.promise(() => exec(docker, ['rm', '--force', name])).pipe(
			Effect.tap((removed) => Effect.sync(() => removed.aborted && removeNow(entry))),
			Effect.ensuring(Effect.sync(() => live.delete(entry)))
		);
	return Effect.runPromise(Effect.acquireUseRelease(Effect.sync(() => {
		const entry = { name, docker };
		live.add(entry);
		return entry;
	}), run, remove));
}
