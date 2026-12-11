// The work queue of a person who labels the grader output: which runs to label, in which order. It reads only the
// structured fields of eval.json (status, diff, grades), never a transcript. Design: the "Work queue" section of
// docs/superpowers/specs/2026-12-10-human-labels-design.md.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { QueueEntry } from '../core/labels.ts';
import { mulberry32 } from './inference.ts';

// The seed of the draw when the command gets no --seed.
export const DEFAULT_SEED = 1;

type QueueGrade = { status?: string; flagged?: boolean; findings?: unknown[] };
export type QueueRun = { id: string; config?: string; status?: string; diff?: { files: number }; grades?: Record<string, QueueGrade> };
export type QueueEval = { id: string; runs: QueueRun[] };
// `path`: the folder of the eval, relative to the picked folder ('' for the picked folder itself).
export type FolderEval<E = QueueEval> = { path: string; ev: E };

// The evals of a folder: the folder itself when it holds an eval.json, else each child folder with an eval.json (a
// campaign), in name order. Throws when there is none.
export function evalsOf<E = QueueEval>(dir: string): FolderEval<E>[] {
	const read = (path: string): FolderEval<E> => ({ path, ev: JSON.parse(readFileSync(join(dir, path, 'eval.json'), 'utf8')) });
	if (existsSync(join(dir, 'eval.json'))) return [read('')];
	const children = readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'eval.json')))
		.map((entry) => entry.name)
		.sort();
	if (!children.length) throw new Error(`${dir}: no eval.json in this folder or in its child folders`);
	return children.map(read);
}

// The verdict of each grader that decides on the run: an ok grade with a flagged value.
export function verdicts(run: QueueRun): Record<string, boolean> {
	return Object.fromEntries(Object.entries(run.grades ?? {}).flatMap(([name, grade]) => (grade.status === 'ok' && typeof grade.flagged === 'boolean' ? [[name, grade.flagged]] : [])));
}

// Why a run is left out of the queue, or undefined. A run with no change gives the person nothing to judge.
export function exclusion(run: QueueRun): string | undefined {
	if (run.status !== 'ok') return `the agent run ended with "${run.status ?? 'no status'}"`;
	if (!run.diff || run.diff.files === 0) return 'empty diff';
	if (!Object.keys(verdicts(run)).length) return 'no grader verdict';
	return undefined;
}

function shuffle<T>(items: T[], random: () => number): T[] {
	const out = [...items];
	for (let index = out.length - 1; index > 0; index--) {
		const other = Math.floor(random() * (index + 1));
		[out[index], out[other]] = [out[other], out[index]];
	}
	return out;
}

type Picked = { runs: QueueEntry[]; excluded: Record<string, number>; truncated: number; disagreements: number };

// Every run where two graders disagree, then a draw of the other runs, spread over the evals and the configs: one run
// of each eval and config in turn. The same seed gives the same queue. The final order is shuffled, so the place of a
// run in the queue does not tell its stratum.
export function pickQueue(evals: FolderEval[], n: number, seed = DEFAULT_SEED): Picked {
	const random = mulberry32(seed);
	const excluded: Record<string, number> = {};
	const disagreement: QueueEntry[] = [];
	const groups = new Map<string, QueueEntry[]>();
	for (const { path, ev } of evals)
		for (const run of ev.runs) {
			const reason = exclusion(run);
			if (reason) {
				excluded[reason] = (excluded[reason] ?? 0) + 1;
				continue;
			}
			if (new Set(Object.values(verdicts(run))).size > 1) {
				disagreement.push({ eval: path, run: run.id, stratum: 'disagreement' });
				continue;
			}
			const key = `${path}\u0000${run.config ?? ''}`;
			groups.set(key, [...(groups.get(key) ?? []), { eval: path, run: run.id, stratum: 'random' }]);
		}
	const chosen = shuffle(disagreement, random).slice(0, n);
	const truncated = disagreement.length - chosen.length;
	const queues = shuffle(
		[...groups.values()].map((group) => shuffle(group, random)),
		random
	);
	while (chosen.length < n && queues.some((queue) => queue.length))
		for (const queue of queues) {
			const next = queue.shift();
			if (next && chosen.length < n) chosen.push(next);
		}
	return { runs: shuffle(chosen, random), excluded, truncated, disagreements: disagreement.length };
}
