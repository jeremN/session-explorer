// Runs eval-runner/recheck.ts on the runs of one eval whose check failed for an infra reason. No agent runs, so the
// recheck spends nothing; the check runs again on the saved diff, in its container. One recheck at a time, and never
// while a campaign runs: both write the eval.json of a campaign, and both use Docker.
// Spec: docs/superpowers/specs/2026-12-18-rerun-failures-design.md, row 2.
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LaunchError } from './launcher.ts';

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
// `eval`: the id of the eval, as the viewer names it. `exitCode`: of the last recheck, once it ended.
export type Recheck = { running: boolean; eval?: string; runs: string[]; log: string[]; exitCode?: number };
export type Rechecker = { start(folder: string, id: string): Promise<{ runs: string[] }>; current(): Recheck; close(): void };

const LOG_LINES = 200;

type Run = { id?: unknown; status?: unknown; acceptance?: { infra?: unknown } };

/** The ids of the runs whose check failed before it judged the agent. A run that never ran has no diff to check. */
export function infraRuns(runs: unknown): string[] {
	if (!Array.isArray(runs)) return [];
	return (runs as Run[]).filter((run) => run?.acceptance?.infra === true && run.status !== 'skipped' && run.status !== 'interrupted' && typeof run.id === 'string').map((run) => run.id as string);
}

export function createRechecker({ busy, spawn = nodeSpawn, script = join(import.meta.dirname, '..', 'eval-runner', 'recheck.ts') }: { busy: () => boolean; spawn?: Spawn; script?: string }): Rechecker {
	let child: ChildProcess | undefined;
	let state: Recheck = { running: false, runs: [], log: [] };
	const push = (text: string) => {
		const lines = text.split('\n').filter(Boolean);
		state.log = [...state.log, ...lines].slice(-LOG_LINES);
	};
	const start = async (folder: string, id: string) => {
		if (state.running) throw new LaunchError(409, `une revérification tourne déjà : ${state.eval}`);
		if (busy()) throw new LaunchError(409, 'une campagne tourne : attendez sa fin');
		let runs: string[];
		try {
			runs = infraRuns(JSON.parse(readFileSync(join(folder, 'eval.json'), 'utf8')).runs);
		} catch {
			throw new LaunchError(400, 'eval.json illisible');
		}
		if (runs.length === 0) throw new LaunchError(400, 'aucun run en panne d’infra dans cette évaluation');
		// The state is taken before the first await: a second request in the same tick gets 409.
		state = { running: true, eval: id, runs, log: [] };
		const started = spawn(process.execPath, [script, folder, '--runs', runs.join(',')], { stdio: ['ignore', 'pipe', 'pipe'] });
		child = started;
		started.stdout?.setEncoding('utf8').on('data', push);
		started.stderr?.setEncoding('utf8').on('data', push);
		started.once('close', (code) => {
			if (child === started) child = undefined;
			state = { ...state, running: false, ...(code === null ? {} : { exitCode: code }) };
		});
		try {
			await new Promise<void>((done, failed) => {
				started.once('error', failed);
				started.once('spawn', done);
			});
		} catch (error) {
			state = { running: false, eval: id, runs, log: [(error as Error).message] };
			throw error;
		}
		return { runs };
	};
	return {
		start,
		current: () => ({ ...state, log: [...state.log] }),
		// The recheck is the child of this server: it ends with it.
		close: () => child?.kill('SIGTERM')
	};
}
