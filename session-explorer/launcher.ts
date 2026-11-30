// The campaign launcher of the viewer: it lists the suites of the config and estimates a campaign. It reads specs and
// eval.json files only. eval-runner/campaign.ts stays the only thing that runs agents.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import type { Config } from '../context-tracer/tracer.ts';
import { loadSpec } from '../eval-runner/spec.ts';
import type { Spec } from '../eval-runner/spec.ts';
import { median } from '../eval-runner/stats.ts';
import type { RunRecord } from '../eval-runner/stats.ts';

export type Task = {
	name: string;
	file: string;
	summary?: string;
	prompt: string;
	acceptance: string;
	hiddenTests: string[];
	perRunUsd: number;
	gradersUsd?: number;
	// Medians of the earlier runs, absent without one.
	configs: { name: string; description?: string; usd?: number; sec?: number }[];
	graders: { name: string; description?: string; usd?: number }[];
};
export type Suite = { name: string; dir: string; tasks: Task[]; errors: { file: string; message: string }[] };

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

// The runs of the earlier evals, by folder and name of their spec: two tasks with one name do not mix.
type History = Map<string, RunRecord[]>;
const historyKey = (dir: string, name: string) => JSON.stringify([dir, name]);

function folders(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));
	} catch {
		return [];
	}
}

function readHistory(evalsDir: string): History {
	const history: History = new Map();
	const evals = [...folders(evalsDir), ...folders(join(evalsDir, 'campaigns')).flatMap(folders)];
	for (const dir of evals) {
		try {
			const saved = JSON.parse(readFileSync(join(dir, 'eval.json'), 'utf8')) as { spec: Spec; runs: RunRecord[] };
			const key = historyKey(saved.spec.dir, saved.spec.name);
			history.set(key, [...(history.get(key) ?? []), ...saved.runs.filter((run) => run.status === 'ok' && !run.cached)]);
		} catch {
			// No eval.json, or a broken one: it has no history.
		}
	}
	return history;
}

function taskOf(spec: Spec, file: string, runs: RunRecord[]): Task {
	const medianOf = (values: unknown[]) => {
		const numbers = values.filter(isNumber);
		return numbers.length > 0 ? median(numbers) : undefined;
	};
	const set = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));
	return {
		name: spec.name,
		file,
		...set('summary', spec.task.summary),
		prompt: spec.task.prompt ?? '',
		acceptance: spec.task.acceptance.command,
		hiddenTests: spec.task.hiddenTests?.paths ?? [],
		perRunUsd: spec.budget.perRunUsd,
		...set('gradersUsd', spec.budget.gradersUsd),
		configs: spec.configs.map(({ name, description }) => {
			const mine = runs.filter((run) => run.config === name);
			return { name, ...set('description', description), ...set('usd', medianOf(mine.map((run) => run.metrics?.cost))), ...set('sec', medianOf(mine.map((run) => run.wallSec))) };
		}),
		graders: (spec.graders ?? []).map(({ name, description, kind }) => {
			const grades = runs.map((run) => run.grades?.[name]).filter((grade) => grade?.status === 'ok');
			// A pattern grader reads the diff: it costs nothing.
			return { name, ...set('description', description), ...set('usd', kind === 'pattern' ? 0 : medianOf(grades.map((grade) => grade!.costUsd))) };
		})
	};
}

export function listSuites(config: Config, evalsDir: string): Suite[] {
	const listed: unknown = config.suites ?? [];
	if (!Array.isArray(listed) || !listed.every((entry) => typeof entry === 'string')) throw new Error('config suites: must be an array of folder paths');
	const history = readHistory(evalsDir);
	const names = new Set<string>();
	return (listed as string[]).map((entry) => {
		const dir = resolve(entry === '~' || entry.startsWith('~/') ? join(homedir(), entry.slice(1)) : entry);
		let name = basename(dir);
		for (let number = 2; names.has(name); number++) name = `${basename(dir)}-${number}`;
		names.add(name);
		const suite: Suite = { name, dir, tasks: [], errors: [] };
		let files: string[];
		try {
			files = readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
		} catch (error) {
			suite.errors.push({ file: entry, message: `cannot read the folder (${(error as NodeJS.ErrnoException).code ?? 'error'})` });
			return suite;
		}
		const loaded: { file: string; spec: Spec }[] = [];
		for (const file of files) {
			try {
				loaded.push({ file, spec: loadSpec(join(dir, file)) });
			} catch (error) {
				suite.errors.push({ file, message: (error as Error).message });
			}
		}
		// Variants of one task share its name. The file named after the spec is the task, or else the first file.
		for (const { file, spec } of loaded) {
			const twins = loaded.filter((other) => other.spec.name === spec.name);
			const chosen = twins.find((other) => other.file === `${spec.name}.json`) ?? twins[0];
			if (chosen.file !== file) suite.errors.push({ file, message: `has the same spec name as ${chosen.file}: ${spec.name}. The suite uses ${chosen.file}.` });
			else suite.tasks.push(taskOf(spec, join(dir, file), history.get(historyKey(spec.dir, spec.name)) ?? []));
		}
		return suite;
	});
}

// The likely spend and time of a campaign. The maximum comes from the runner (--dry-run --json).
export function estimate(tasks: Task[], configs: string[], runs: number, graders: string[]): { runs: number; usd: number; sec?: number } {
	let usd = 0;
	let sec: number | undefined = 0;
	const perTask = configs.length * runs;
	for (const task of tasks) {
		for (const name of configs) {
			const config = task.configs.find((entry) => entry.name === name);
			usd += runs * (config?.usd ?? task.perRunUsd);
			sec = sec === undefined || config?.sec === undefined ? undefined : sec + runs * config.sec;
		}
		const grading = task.graders.filter((grader) => graders.includes(grader.name)).reduce((sum, grader) => sum + (grader.usd === undefined ? (task.gradersUsd ?? 0) : perTask * grader.usd), 0);
		// The runner stops the graders of a task at their budget.
		usd += Math.min(grading, task.gradersUsd ?? Infinity);
	}
	return { runs: tasks.length * perTask, usd: Math.round(usd * 100) / 100, ...(sec === undefined ? {} : { sec: Math.round(sec) }) };
}
