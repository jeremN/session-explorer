// The campaign launcher of the viewer: it lists the suites of the config, estimates a campaign, and owns the one child
// process that runs it. eval-runner/campaign.ts stays the only thing that runs agents.
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type Current = { running: boolean; id?: string; startedAt?: string; log: string[]; done: number; planned: number; spent: number; exitCode?: number; resumable: boolean; last?: string };
export type Plan = { maxUsd: number; gradersUsd: number | null; runs: number };
export type Launcher = { plan(body: unknown): Promise<Plan>; start(body: unknown): Promise<{ id: string }>; current(): Current; stop(now: boolean): void; close(): void };

export class LaunchError extends Error {
	status: 400 | 409;
	constructor(status: 400 | 409, message: string) {
		super(message);
		this.status = status;
	}
}

const ID = /^[0-9]{8}-[0-9]{6}-[a-z0-9-]+$/;
const LOG_LINES = 200;
const LOG_BYTES = 256 * 1024;
const PLAN_TIMEOUT_MS = 180_000;

const bad = (message: string): never => {
	throw new LaunchError(400, message);
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// A list of names, each one in `known`. The messages are in French: the page shows them.
function names(value: unknown, field: string, known: string[]): string[] {
	if (!Array.isArray(value)) return bad(`${field} : liste attendue`);
	for (const entry of value) if (typeof entry !== 'string' || !known.includes(entry)) bad(`${field} : nom inconnu`);
	if (new Set(value).size !== value.length) bad(`${field} : nom en double`);
	return value as string[];
}

// The campaign file of a request. Each name is one of the listing, and each path comes from the listing.
function campaignOf(body: unknown, suites: Suite[]) {
	if (!isObject(body)) return bad('objet attendu');
	const suite = suites.find((entry) => entry.name === body.suite) ?? bad('suite : nom inconnu');
	const chosen = names(body.tasks, 'tasks', suite.tasks.map((task) => task.name));
	if (chosen.length === 0) bad('tasks : une tâche ou plus');
	const tasks = chosen.map((name) => suite.tasks.find((task) => task.name === name)!);
	const configs = names(body.configs, 'configs', tasks[0].configs.map((config) => config.name).filter((name) => tasks.every((task) => task.configs.some((config) => config.name === name))));
	if (configs.length < 2) bad('configs : deux configs ou plus');
	const [reference] = names([body.reference], 'reference', configs);
	const { runs } = body;
	if (typeof runs !== 'number' || !Number.isInteger(runs) || runs < 1 || runs > 20) return bad('runs : entier de 1 à 20');
	const graders = names(body.graders, 'graders', tasks.flatMap((task) => task.graders.map((grader) => grader.name)));
	// Up to the cent. A float error must not stop the last run.
	const cents = (value: number) => Math.ceil(value * 100 - 1e-6) / 100;
	const usd = cents(tasks.reduce((sum, task) => sum + task.perRunUsd * configs.length * runs, 0));
	const gradersUsd = cents(tasks.filter((task) => task.graders.some((grader) => graders.includes(grader.name))).reduce((sum, task) => sum + (task.gradersUsd ?? 0), 0));
	const slug = suite.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'suite';
	return { name: `launcher-${slug}`, specs: tasks.map((task) => task.file), configs, reference, runs, graders, budget: { usd, ...(gradersUsd > 0 ? { gradersUsd } : {}) } };
}

// The command line of a live process, or undefined.
function commandOf(pid: number): string | undefined {
	try {
		return execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
	} catch {
		return undefined;
	}
}

// Another process runs this campaign: a resume from a terminal, for example.
function runsElsewhere(script: string, id: string): boolean {
	try {
		const commands = execFileSync('ps', ['-ww', '-axo', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
		return commands.split('\n').some((command) => command.includes(basename(script)) && command.includes(id));
	} catch {
		return false;
	}
}

// The last lines of a file. Only its end is read.
function tail(file: string): string[] {
	let fd: number;
	try {
		fd = openSync(file, 'r');
	} catch {
		return [];
	}
	try {
		const { size } = fstatSync(fd);
		const length = Math.min(size, LOG_BYTES);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		const lines = buffer.toString('utf8').replace(/\n$/, '').split('\n');
		return lines.length === 1 && lines[0] === '' ? [] : lines.slice(-LOG_LINES);
	} finally {
		closeSync(fd);
	}
}

type Saved = { status: 'running' | 'done' | 'interrupted'; spent: number; gradersSpent: number; results: { status: string }[] };

export function createLauncher({ suites, outDir, spawn = nodeSpawn, script = join(import.meta.dirname, '..', 'eval-runner', 'campaign.ts') }: { suites: () => Suite[]; outDir: string; spawn?: Spawn; script?: string }): Launcher {
	const campaigns = join(outDir, 'campaigns');
	const files = join(campaigns, 'launcher');
	const path = (id: string, ext: string) => join(files, `${id}.${ext}`);
	// The campaign of this server. `pid` is absent until the child has started.
	let slot: { id: string; pid?: number; startedAt: string } | undefined;
	let ended: { id: string; exitCode?: number } | undefined;

	const readSaved = (id: string): Saved | undefined => {
		try {
			return JSON.parse(readFileSync(join(campaigns, id, 'campaign.json'), 'utf8'));
		} catch {
			return undefined;
		}
	};
	// The campaign that runs: the one of this server, or one that an earlier server started. A pid can be used again by
	// another process, so the command line must name the script and the campaign.
	const live = (): typeof slot => {
		if (slot) return slot;
		let entries: string[];
		try {
			entries = readdirSync(files).filter((file) => file.endsWith('.pid'));
		} catch {
			return undefined;
		}
		for (const entry of entries) {
			const id = basename(entry, '.pid');
			const pid = Number(readFileSync(join(files, entry), 'utf8'));
			const command = Number.isInteger(pid) && pid > 1 ? commandOf(pid) : undefined;
			if (command?.includes(script) && command.includes(id)) return { id, pid, startedAt: statSync(join(files, entry)).mtime.toISOString() };
		}
		return undefined;
	};
	const newest = () => {
		try {
			return readdirSync(campaigns).filter((name) => ID.test(name) && existsSync(join(campaigns, name, 'campaign.json'))).sort().at(-1);
		} catch {
			return undefined;
		}
	};
	// A campaign that says `running` and does not run was cut. A terminal can run one that this launcher did not start.
	const resumable = (id: string, saved = readSaved(id)) => saved?.status === 'interrupted' || (saved?.status === 'running' && existsSync(path(id, 'json')));

	// Starts campaign.ts in its own process group, so it outlives the page and the server.
	const launch = async (id: string, args: string[]) => {
		const log = openSync(path(id, 'log'), 'a');
		let child: ChildProcess;
		try {
			child = spawn(process.execPath, [script, ...args, '--out', outDir], { detached: true, stdio: ['ignore', log, log] });
		} finally {
			closeSync(log);
		}
		child.once('exit', (code) => {
			rmSync(path(id, 'pid'), { force: true });
			ended = { id, ...(code === null ? {} : { exitCode: code }) };
			slot = undefined;
		});
		await new Promise<void>((done, failed) => {
			child.once('error', failed);
			child.once('spawn', done);
		});
		// The child can have ended by now.
		if (slot?.id === id && child.exitCode === null) {
			slot.pid = child.pid;
			writeFileSync(path(id, 'pid'), String(child.pid));
		}
		child.unref();
		return { id };
	};

	const start = async (body: unknown) => {
		const busy = live();
		if (busy) throw new LaunchError(409, `une campagne tourne déjà : ${busy.id}`);
		const startedAt = new Date().toISOString();
		if (isObject(body) && 'resume' in body) {
			const id = body.resume;
			if (typeof id !== 'string' || !ID.test(id) || !resumable(id)) return bad('resume : cette campagne ne se reprend pas');
			if (runsElsewhere(script, id)) throw new LaunchError(409, `un autre processus exécute déjà cette campagne : ${id}`);
			// The slot is taken before the first await: a second request in the same tick gets 409.
			slot = { id, startedAt };
			try {
				mkdirSync(files, { recursive: true });
				return await launch(id, ['--resume', join(campaigns, id)]);
			} catch (error) {
				slot = undefined;
				throw error;
			}
		}
		const campaign = campaignOf(body, suites());
		let at = Date.now();
		const idAt = () => `${new Date(at).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${campaign.name}`;
		while (existsSync(path(idAt(), 'json')) || existsSync(join(campaigns, idAt()))) at += 1000;
		const id = idAt();
		slot = { id, startedAt };
		try {
			mkdirSync(files, { recursive: true });
			writeFileSync(path(id, 'json'), JSON.stringify(campaign, null, '\t'));
			return await launch(id, [path(id, 'json'), '--id', id]);
		} catch (error) {
			slot = undefined;
			throw error;
		}
	};

	const plan = async (body: unknown): Promise<Plan> => {
		const campaign = campaignOf(body, suites());
		const dir = mkdtempSync(join(tmpdir(), 'launcher-plan-'));
		try {
			const file = join(dir, 'campaign.json');
			writeFileSync(file, JSON.stringify(campaign));
			const child = spawn(process.execPath, [script, file, '--dry-run', '--json', '--out', outDir], { stdio: ['ignore', 'pipe', 'pipe'], timeout: PLAN_TIMEOUT_MS });
			let out = '';
			let err = '';
			child.stdout!.setEncoding('utf8').on('data', (text: string) => (out += text));
			child.stderr!.setEncoding('utf8').on('data', (text: string) => (err += text));
			const code = await new Promise<number | null>((done, failed) => {
				child.once('error', failed);
				child.once('close', done);
			});
			if (code !== 0) return bad(err.split('\n\nUsage:')[0].trim().slice(0, 500) || `campaign.ts s'est arrêté (code ${code ?? 'inconnu'})`);
			const { runs, maxUsd, gradersUsd } = JSON.parse(out) as Plan;
			return { runs, maxUsd, gradersUsd };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	const current = (): Current => {
		const running = live();
		const id = running?.id ?? ended?.id ?? newest();
		const saved = id === undefined ? undefined : readSaved(id);
		const results = saved?.results ?? [];
		return {
			running: running !== undefined,
			...(id === undefined ? {} : { id }),
			...(running ? { startedAt: running.startedAt } : {}),
			log: id === undefined ? [] : tail(path(id, 'log')),
			done: results.filter((result) => !['pending', 'interrupted'].includes(result.status)).length,
			planned: results.length,
			spent: Math.round(((saved?.spent ?? 0) + (saved?.gradersSpent ?? 0)) * 100) / 100,
			...(!running && ended && ended.id === id && ended.exitCode !== undefined ? { exitCode: ended.exitCode } : {}),
			resumable: !running && id !== undefined && resumable(id, saved),
			...(!running && id !== undefined ? { last: id } : {})
		};
	};

	const stop = (now: boolean) => {
		const running = live();
		if (!running) throw new LaunchError(409, 'aucune campagne ne tourne');
		const dir = join(campaigns, running.id);
		// Before its folder exists, the campaign has started no run: an interruption loses nothing.
		if (!now && existsSync(dir)) return writeFileSync(join(dir, 'stop'), '');
		if (running.pid === undefined) throw new LaunchError(409, 'la campagne démarre');
		process.kill(running.pid, 'SIGINT');
	};

	const close = () => {
		try {
			stop(false);
		} catch {
			// No campaign runs.
		}
	};

	return { plan, start, current, stop, close };
}
