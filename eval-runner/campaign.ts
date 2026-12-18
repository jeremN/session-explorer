// Campaign: several specs (tasks) under several configs, with one budget, one reference config and a report.
// Usage: node eval-runner/campaign.ts <campaign.json> [--dry-run [--json]] [--no-grade] [--id <id>] [--resume <campaignDir> [--rerun]] [--keep] [--claude <path>] [--codex <path>] [--opencode <path>] [--grok <path>] [--docker <path>] [--out <dir>]
// Exit codes: 0 done (or --help, or a dry run), 1 a run failed to start or an I/O error, 2 invalid file or arguments, 130 stopped by Ctrl-C.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { buildReport, renderReport } from './campaign-report.ts';
import type { Report } from './campaign-report.ts';
import { removeLiveContainers } from './check-container.ts';
import { claudeToken } from './container.ts';
import { killLiveGroups, realExec } from './exec.ts';
import type { Exec } from './exec.ts';
import { gradeRuns } from './grade.ts';
import { prepareEval, runOne, saveEval, spentBy, startEval } from './run.ts';
import type { Options, Prepared } from './run.ts';
import { schedule } from './schedule.ts';
import type { Job } from './schedule.ts';
import { loadSpec } from './spec.ts';
import { SpecError } from './spec-error.ts';
import { runnerConfig, specVars, usedVars } from './vars.ts';
import type { Spec } from './spec.ts';
import { median } from './stats.ts';
import type { RunRecord } from './stats.ts';
import { changeNote, sourceStatus, treeWarning } from './workspace.ts';
import { z } from 'zod';

import { parseOrThrow } from '../core/zod.ts';
import { CAMPAIGN, CAMPAIGNS } from '../core/schema.ts';

const USAGE = `Usage: node eval-runner/campaign.ts <campaign.json> [--dry-run [--json]] [--no-grade] [--id <id>] [--resume <campaignDir> [--rerun]] [--keep] [--claude <path>] [--codex <path>] [--opencode <path>] [--grok <path>] [--docker <path>] [--out <dir>]

  <campaign.json>  the campaign: the specs, the configs, the reference, the runs, the order and the budget
  --dry-run        validate the file and print the planned runs. Starts no agent and writes nothing.
  --json           with --dry-run: print one JSON line { id, runs, maxUsd, gradersUsd } and nothing else.
                   gradersUsd is the cap of the graders, or null when a command grader has none.
  --id ID          the id of the campaign, YYYYMMDD-HHMMSS-<name>, and its folder. Not with --resume.
  --no-grade       do not run the graders of the specs after the runs. eval-runner/grade.ts runs them later.
  --resume DIR     run again the runs of the campaign directory DIR that are missing or interrupted. The file is optional.
  --rerun          with --resume: also run again the runs that failed for a reason outside the agent: a transient agent
                   error (transient: true) and a run that the budget skipped. The old record moves to "replaced" in
                   eval.json. A failed check and a timeout are results: they never run again.
  --keep           keep the clone of every run
  --claude P       the claude executable (default: claude)
  --codex P        the codex executable (default: codex)
  --opencode P     the opencode executable (default: opencode)
  --grok P         the grok executable (default: grok)
  --docker P       the docker executable, for a config with container: true (default: docker)
  --out DIR        where the results go (default: eval-runner/out). The campaign goes in DIR/campaigns/<id>.

  Ctrl-C stops the campaign: queued runs never start, running runs are killed, and campaign.json is written.
  A second Ctrl-C exits at once. --resume then runs what is left.
  A file named stop in the folder of the campaign ends it after the running runs: the graders run, then --resume
  runs what is left.
`;

export type Campaign = {
	name: string;
	specs: { path: string; spec: Spec }[];
	// The configs of the campaign, in this order. Each spec keeps these configs only.
	configs: string[];
	reference: string;
	runs: number;
	order: 'interleaved' | 'grouped';
	concurrency: number;
	budget: { usd: number; gradersUsd?: number };
	retries: number;
	// The file as given, with the spec paths made absolute. campaign.json keeps it, so --resume needs no file.
	file: Record<string, unknown>;
};

// The shape of a campaign file. The checks against the specs (configs, graders, names) come after the specs load.
const text = z.string({ error: 'required string' }).min(1, 'required string');
const integer = (min: number, max: number) => z.number({ error: `required integer from ${min} to ${max}` }).refine((value) => Number.isInteger(value) && value >= min && value <= max, `required integer from ${min} to ${max}`);
const positive = z.number({ error: 'required number above 0' }).refine((value) => Number.isFinite(value) && value > 0, 'required number above 0');
const unknownField = (message: string) => (issue: z.core.$ZodRawIssue) => (issue.code === 'unrecognized_keys' ? 'unknown field' : message);
const campaignSchema = z.strictObject(
	{
		name: text.regex(/^[a-z0-9-]+$/, 'must match [a-z0-9-]+'),
		specs: z.array(text, { error: 'required non-empty array of spec paths' }).min(1, 'required non-empty array of spec paths'),
		reference: text,
		runs: integer(1, 20),
		order: z.enum(['interleaved', 'grouped'], { error: 'interleaved or grouped' }).optional(),
		concurrency: integer(1, 16).optional(),
		retries: integer(0, 5).optional(),
		budget: z.strictObject({ usd: positive, gradersUsd: positive.optional() }, { error: unknownField('required object { usd, gradersUsd? }') }),
		configs: z.array(text, { error: 'required array of config names' }).optional(),
		graders: z.array(text, { error: 'required array of grader names' }).optional()
	},
	{ error: unknownField('required object') }
);
const fail = (field: string, problem: string): never => {
	throw new SpecError(`${field}: ${problem}`);
};

// `load` reads one spec. The tests give a fake one.
export function validateCampaign(raw: unknown, dir: string, load: (path: string) => Spec = loadSpec): Campaign {
	const parsed = parseOrThrow(campaignSchema, raw, 'campaign', (message) => new SpecError(message));
	const { name, reference, runs } = parsed;
	const paths = parsed.specs.map((path) => resolve(dir, path));
	if (new Set(paths).size !== paths.length) fail('campaign.specs', 'duplicate spec path');
	const order = parsed.order ?? 'interleaved';
	const concurrency = parsed.concurrency ?? 1;
	const retries = parsed.retries ?? 0;
	const budget = { usd: parsed.budget.usd, ...(parsed.budget.gradersUsd === undefined ? {} : { gradersUsd: parsed.budget.gradersUsd }) };

	const specs = paths.map((path) => ({ path, spec: load(path) }));
	const names = specs.map(({ spec }) => spec.name);
	if (new Set(names).size !== names.length) fail('campaign.specs', 'two specs have the same name: each name is the folder of its results');
	const namesOf = ({ spec }: { spec: Spec }) => spec.configs.map((config) => config.name);
	const common = namesOf(specs[0]).filter((config) => specs.every((entry) => namesOf(entry).includes(config)));
	let configs: string[];
	if (parsed.configs === undefined) {
		// Without `configs`, a config that one spec has and another lacks is an error: it names the common ones to keep.
		for (const entry of specs) {
			const odd = namesOf(entry).filter((config) => !common.includes(config));
			if (odd.length > 0) fail('campaign.configs', `${entry.spec.name} has the config ${odd.join(', ')} that another spec lacks. List the common configs in campaign.configs: ${common.join(', ') || 'none'}`);
		}
		configs = common;
	} else {
		configs = parsed.configs;
		if (new Set(configs).size !== configs.length) fail('campaign.configs', 'duplicate config name');
		for (const config of configs) {
			const lacking = specs.filter((entry) => !namesOf(entry).includes(config));
			if (lacking.length > 0) fail('campaign.configs', `the config ${config} is not in the spec ${lacking.map(({ spec }) => spec.name).join(', ')}`);
		}
	}
	if (!configs.includes(reference)) fail('campaign.reference', `${reference} is not one of the configs: ${configs.join(', ')}`);
	if (configs.length < 2) fail('campaign.configs', 'a campaign compares at least two configs');
	// Without `graders`, every grader of each spec runs.
	if (parsed.graders !== undefined) {
		const graders = parsed.graders;
		if (new Set(graders).size !== graders.length) fail('campaign.graders', 'duplicate grader name');
		for (const grader of graders) if (!specs.some(({ spec }) => spec.graders?.some((entry) => entry.name === grader))) fail('campaign.graders', `no spec has the grader ${grader}`);
		for (const { spec } of specs) {
			const kept = (spec.graders ?? []).filter((grader) => graders.includes(grader.name));
			if (kept.length > 0) spec.graders = kept;
			else delete spec.graders;
		}
	}
	// Each spec keeps the campaign configs, in the order of the campaign, and the campaign sets its runs.
	for (const { spec } of specs) {
		spec.configs = configs.map((config) => spec.configs.find((entry) => entry.name === config)!);
		spec.runs = runs;
	}
	return { name, specs, configs, reference, runs, order, concurrency, budget, retries, file: { ...(raw as Record<string, unknown>), specs: paths } };
}

export type PlannedJob = { key: string; spec: string; config: string; index: number; id: string };

// The runs of the campaign in the order in which they start. Interleaved: run by run, and inside a run spec by spec,
// then config by config, so a drift of the API or of the cache spreads over every config. Grouped: spec, config, run.
// `skip`: keys that already have a record (a resume).
export function planCampaign(specs: { name: string }[], configs: string[], runs: number, order: 'interleaved' | 'grouped', skip: Set<string> = new Set()): PlannedJob[] {
	const job = (spec: string, config: string, index: number): PlannedJob => ({ key: `${spec}/${config}-${index}`, spec, config, index, id: `${config}-${index}` });
	const all: PlannedJob[] = [];
	if (order === 'interleaved') {
		for (let index = 1; index <= runs; index++) for (const { name } of specs) for (const config of configs) all.push(job(name, config, index));
	} else {
		for (const { name } of specs) for (const config of configs) for (let index = 1; index <= runs; index++) all.push(job(name, config, index));
	}
	return all.filter((entry) => !skip.has(entry.key));
}

type CliOptions = { file?: string; resume?: string; rerun?: boolean; id?: string; dryRun: boolean; json: boolean; noGrade: boolean; keep: boolean; bin: Options['bin']; docker: string; out: string };

function parseArgs(argv: string[]): CliOptions | 'help' {
	const options: CliOptions = { dryRun: false, json: false, noGrade: false, keep: false, bin: { claude: 'claude', codex: 'codex', opencode: 'opencode', grok: 'grok' }, docker: 'docker', out: join(import.meta.dirname, 'out') };
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const value = () => {
			const next = argv[++index];
			if (next === undefined) throw new SpecError(`${flag}: value required`);
			return next;
		};
		if (flag === '--help' || flag === '-h') return 'help';
		else if (flag === '--dry-run') options.dryRun = true;
		else if (flag === '--json') options.json = true;
		else if (flag === '--id') options.id = value();
		else if (flag === '--no-grade') options.noGrade = true;
		else if (flag === '--keep') options.keep = true;
		else if (flag === '--resume') options.resume = resolve(value());
		else if (flag === '--rerun') options.rerun = true;
		else if (flag === '--claude') options.bin.claude = value();
		else if (flag === '--codex') options.bin.codex = value();
		else if (flag === '--opencode') options.bin.opencode = value();
		else if (flag === '--grok') options.bin.grok = value();
		else if (flag === '--docker') options.docker = value();
		else if (flag === '--out') options.out = resolve(value());
		else if (flag.startsWith('-')) throw new SpecError(`${flag}: unknown option`);
		else if (options.file) throw new SpecError(`${flag}: only one campaign file is allowed`);
		else options.file = flag;
	}
	if (!options.file && !options.resume) throw new SpecError('<campaign.json>: required');
	if (options.json && !options.dryRun) throw new SpecError('--json: only with --dry-run');
	if (options.rerun && !options.resume) throw new SpecError('--rerun: only with --resume');
	if (options.id !== undefined) {
		if (options.resume) throw new SpecError('--id: not with --resume, which keeps the id of the campaign');
		if (!/^[0-9]{8}-[0-9]{6}-[a-z0-9-]+$/.test(options.id)) throw new SpecError('--id: must match YYYYMMDD-HHMMSS-[a-z0-9-]+');
		if (existsSync(join(options.out, 'campaigns', options.id))) throw new SpecError(`--id: ${options.id} exists`);
	}
	return options;
}

type Result = { spec: string; id: string; config: string; status: string; attempts: number; costUsd: number };
// What campaign.json holds.
type Saved = {
	schema: typeof CAMPAIGN;
	id: string;
	name: string;
	generatedAt: string;
	status: 'running' | 'done' | 'interrupted';
	file: Record<string, unknown>;
	reference: string;
	configs: string[];
	order: Campaign['order'];
	runs: number;
	concurrency: number;
	retries: number;
	budget: Campaign['budget'];
	spent: number;
	gradersSpent: number;
	specs: { name: string; path: string; evalId: string; baseSha: string }[];
	results: Result[];
	// The variables of the config that the specs name. A resume refuses another value.
	vars?: Record<string, string>;
	report?: Report;
};

const dollars = (value: number) => Math.round(value * 100) / 100;
const stamp = (now = new Date()) => now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const BUDGET_NOTE = 'the campaign budget would pass';
// A run whose failure says nothing about the agent: an outage of its API or a signal, or a start that the budget
// refused. --rerun takes these. A failed check and a timeout are results and never run again.
// Spec: docs/superpowers/specs/2026-12-18-rerun-failures-design.md.
export const rerunnable = (run: RunRecord) => (run.status === 'error' && run.transient === true) || (run.status === 'skipped' && run.note === BUDGET_NOTE);

function readSaved(dir: string): Saved {
	const file = join(dir, 'campaign.json');
	let saved: Saved;
	try {
		saved = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		throw new SpecError(`--resume: cannot read ${file}`);
	}
	if (saved.schema !== CAMPAIGN) throw new SpecError(`--resume: ${file} is no campaign`);
	return saved;
}

function writeCampaignIndex(out: string) {
	const root = join(out, 'campaigns');
	const campaigns = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const file = join(root, entry.name, 'campaign.json');
		if (!entry.isDirectory() || !existsSync(file)) continue;
		const saved = JSON.parse(readFileSync(file, 'utf8')) as Saved;
		campaigns.push({ id: saved.id, name: saved.name, generatedAt: saved.generatedAt, status: saved.status, specs: saved.specs.map((spec) => spec.name), configs: saved.configs, reference: saved.reference, runs: saved.results.length, cost: saved.spent });
	}
	campaigns.sort((a, b) => b.id.localeCompare(a.id));
	writeFileSync(join(root, 'index.json'), JSON.stringify({ schema: CAMPAIGNS, campaigns }));
}

// `startedAt`: when the process started. A stop file that came later counts, also on a resume.
export type Hooks = { signal?: AbortSignal; backoffMs?: number; startedAt?: number };

// One spec of the campaign while it runs.
type SpecState = { prepared: Prepared; runs: RunRecord[]; replaced: RunRecord[]; spent: number; costs: number[] };

export async function runCampaign(argv: string[], exec: Exec = realExec, { signal: outer, backoffMs = 5000, startedAt = Date.now() }: Hooks = {}): Promise<number> {
	// The login token of a Claude container leaves the environment before any command starts (see container.ts).
	claudeToken();
	let cli: CliOptions | 'help';
	let campaign: Campaign;
	let previous: Saved | undefined;
	const vars: Record<string, string> = {};
	try {
		cli = parseArgs(argv);
		if (cli === 'help') {
			console.log(USAGE);
			return 0;
		}
		previous = cli.resume ? readSaved(cli.resume) : undefined;
		let raw: unknown;
		if (cli.file) {
			try {
				raw = JSON.parse(readFileSync(cli.file, 'utf8'));
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				throw new SpecError(`${cli.file}: ${code ? `cannot read the file (${code})` : 'not valid JSON'}`);
			}
		} else raw = previous!.file;
		campaign = validateCampaign(raw, cli.file ? dirname(resolve(cli.file)) : cli.resume!);
		const values = specVars(runnerConfig());
		for (const { path } of campaign.specs) Object.assign(vars, usedVars(readFileSync(path, 'utf8'), values));
		if (previous) {
			for (const [name, value] of Object.entries(previous.vars ?? {})) if (values[name] !== value) throw new SpecError(`--resume: vars.${name} changed since the campaign started. Put its value back, or start a new campaign.`);
			if (previous.name !== campaign.name) throw new SpecError(`--resume: the campaign is ${previous.name}, the file is ${campaign.name}`);
			if (previous.specs.map((spec) => spec.name).join() !== campaign.specs.map(({ spec }) => spec.name).join()) throw new SpecError('--resume: the specs of the file are not the specs of the campaign');
		}
	} catch (error) {
		if (!(error instanceof SpecError)) throw error;
		console.error(`${error.message}\n\n${USAGE}`);
		return error.exitCode;
	}

	const campaignId = previous?.id ?? cli.id ?? `${stamp()}-${campaign.name}`;
	const campaignsDir = join(cli.out, 'campaigns');
	const campaignDir = cli.resume ?? join(campaignsDir, campaignId);
	// The stop of the earlier start goes. One that came since this start counts.
	const stopFile = join(campaignDir, 'stop');
	if (previous && !cli.dryRun && (statSync(stopFile, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < startedAt) rmSync(stopFile);
	// A campaign never reads or writes the run cache: a reused run would break the order and the counts.
	const options: Options = { specPath: '', dryRun: cli.dryRun, keep: cli.keep, noCache: true, noGrade: cli.noGrade, bin: cli.bin, docker: cli.docker, out: cli.out };

	const states = new Map<string, SpecState>();
	// The guard window of the last run of each repo: its status right before the run and right after it.
	const windows = new Map<string, { before: string; after: string }>();
	for (const [position, { spec }] of campaign.specs.entries()) {
		const evalId = `${campaignId}-${spec.name}`;
		const prepared = await prepareEval(exec, spec, options, { evalId, evalDir: join(campaignDir, spec.name), baseSha: previous?.specs[position].baseSha, cache: false });
		if ('code' in prepared) return prepared.code;
		// Records of an earlier start stay, except the interrupted ones: those run again. With --rerun, the outages run
		// again too, and their records move to `replaced`.
		let runs: RunRecord[] = [];
		let replaced: RunRecord[] = [];
		if (previous) {
			try {
				const saved = JSON.parse(readFileSync(join(prepared.evalDir, 'eval.json'), 'utf8')) as { runs: RunRecord[]; checkImage?: string; replaced?: RunRecord[] };
				runs = saved.runs.filter((run) => run.status !== 'interrupted');
				replaced = saved.replaced ?? [];
				if (cli.rerun) {
					replaced = [...replaced, ...runs.filter(rerunnable)];
					runs = runs.filter((run) => !rerunnable(run));
				}
				// Runs of two images are not comparable.
				if (runs.length > 0 && saved.checkImage !== prepared.imageId) {
					console.error(`${spec.name}: the image ${spec.task.container?.image ?? '(none)'} changed since the campaign started. Put the image back, or start a new campaign.`);
					return 2;
				}
			} catch {
				runs = [];
			}
		}
		states.set(spec.name, { prepared, runs, replaced, spent: 0, costs: [] });
	}
	const specsOf = campaign.specs.map(({ spec }) => spec);
	const have = new Set([...states.entries()].flatMap(([name, state]) => state.runs.map((run) => `${name}/${run.id}`)));
	const planned = planCampaign(specsOf, campaign.configs, campaign.runs, campaign.order, have);
	const allKeys = planCampaign(specsOf, campaign.configs, campaign.runs, campaign.order);
	const perRun = (name: string) => states.get(name)!.prepared.spec.budget.perRunUsd;
	const spentBefore = previous?.spent ?? 0;
	const maxSpend = Math.min(planned.reduce((sum, job) => sum + perRun(job.spec), 0), campaign.budget.usd - spentBefore);

	if (cli.json) {
		// The caps that the runner enforces. A spec with a command grader and no cap has none: null says so.
		const graded = cli.noGrade ? [] : specsOf.filter((spec) => spec.graders?.some((grader) => grader.kind === 'command'));
		const caps = graded.map((spec) => spec.budget.gradersUsd);
		const left = campaign.budget.gradersUsd === undefined ? undefined : Math.max(0, campaign.budget.gradersUsd - (previous?.gradersSpent ?? 0));
		const gradersUsd = graded.length === 0 ? 0 : (left ?? (caps.some((cap) => cap === undefined) ? null : caps.reduce<number>((sum, cap) => sum + cap!, 0)));
		console.log(JSON.stringify({ id: campaignId, runs: planned.length, maxUsd: dollars(maxSpend), gradersUsd: gradersUsd === null ? null : dollars(gradersUsd) }));
		return 0;
	}
	console.log(`Campaign ${campaignId}: ${planned.length} runs (${specsOf.length} specs x ${campaign.configs.length} configs x ${campaign.runs}, order ${campaign.order}, concurrency ${campaign.concurrency}${previous ? `, ${have.size} already done` : ''})`);
	console.log(`Reference: ${campaign.reference}`);
	for (const [position, job] of planned.entries()) console.log(`[${position + 1}] ${job.spec} ${job.id}`);
	console.log(`Maximum spend: ${dollars(maxSpend)} $ (budget ${campaign.budget.usd} $${previous ? `, ${dollars(spentBefore)} $ spent` : ''}, per run ${[...new Set(specsOf.map((spec) => spec.budget.perRunUsd))].join(' or ')} $)`);
	if (cli.dryRun) return 0;

	// Ctrl-C reaches the scheduler through this signal. An error of the working tree aborts through it too.
	const controller = new AbortController();
	if (outer?.aborted) controller.abort();
	outer?.addEventListener('abort', () => controller.abort(), { once: true });
	// A stop file ends the campaign after the running runs: no job starts, and nothing is killed. A kill stops the jobs too.
	const stopper = new AbortController();
	controller.signal.addEventListener('abort', () => stopper.abort(), { once: true });
	if (controller.signal.aborted) stopper.abort();
	const checkStop = () => {
		if (existsSync(stopFile)) stopper.abort();
	};
	let fatal = false;
	let anyFailed = false;

	for (const state of states.values()) {
		await startEval(exec, state.prepared);
		state.spent = previous ? (readEvalSpent(state.prepared.evalDir) ?? 0) : 0;
		state.costs = state.runs.map((run) => run.cliCostUsd).filter((value): value is number => typeof value === 'number');
	}
	mkdirSync(campaignDir, { recursive: true });
	const attempts = new Map<string, { attempts: number; costUsd: number }>(previous?.results.map((result) => [`${result.spec}/${result.id}`, { attempts: result.attempts, costUsd: result.costUsd }]));
	let gradersSpent = previous?.gradersSpent ?? 0;
	const totalSpent = () => [...states.values()].reduce((sum, state) => sum + state.spent, 0);
	let report: Report | undefined;

	const resultOf = (key: string): Result => {
		const [spec, id] = key.split('/');
		const record = states.get(spec)!.runs.find((run) => run.id === id);
		const status = !record ? 'pending' : record.status === 'skipped' && record.note === BUDGET_NOTE ? 'budget' : record.status;
		const known = attempts.get(key);
		return { spec, id, config: id.replace(/-\d+$/, ''), status, attempts: known?.attempts ?? 0, costUsd: dollars(known?.costUsd ?? 0) };
	};
	const writeCampaign = (status: Saved['status']) => {
		const saved: Saved = {
			schema: CAMPAIGN,
			id: campaignId,
			name: campaign.name,
			generatedAt: new Date().toISOString(),
			status,
			file: campaign.file,
			reference: campaign.reference,
			configs: campaign.configs,
			order: campaign.order,
			runs: campaign.runs,
			concurrency: campaign.concurrency,
			retries: campaign.retries,
			budget: campaign.budget,
			spent: dollars(totalSpent()),
			gradersSpent: dollars(gradersSpent),
			specs: [...states.entries()].map(([name, state], position) => ({ name, path: campaign.specs[position].path, evalId: state.prepared.evalId, baseSha: state.prepared.baseSha })),
			...(Object.keys(vars).length > 0 ? { vars } : {}),
			results: allKeys.map((job) => resultOf(job.key)),
			...(report ? { report } : {})
		};
		writeFileSync(join(campaignDir, 'campaign.json'), JSON.stringify(saved));
		writeCampaignIndex(cli.out);
	};
	const upsert = (state: SpecState, record: RunRecord) => {
		const at = state.runs.findIndex((run) => run.id === record.id);
		if (at === -1) state.runs.push(record);
		else state.runs[at] = record;
	};
	const save = (name: string) => {
		const state = states.get(name)!;
		saveEval(state.prepared, state.runs, state.spent, state.replaced);
	};
	for (const name of states.keys()) save(name);
	writeCampaign('running');

	// The reservation of a run: the median cost of the runs of its spec that finished, or the cap of the run.
	const estimate = (name: string) => {
		const { costs } = states.get(name)!;
		return costs.length > 0 ? Math.max(median(costs), 0.01) : perRun(name);
	};
	let finished = 0;
	const jobs: Job[] = planned.map((job) => ({
		id: job.key,
		estimateUsd: () => estimate(job.spec),
		// The signal of the scheduler is the stop: a running run gets the one of the kill.
		run: async () => {
			const state = states.get(job.spec)!;
			const { prepared } = state;
			const config = prepared.spec.configs.find((entry) => entry.name === job.config)!;
			const known = attempts.get(job.key) ?? { attempts: 0, costUsd: 0 };
			attempts.set(job.key, known);
			if (prepared.editErrors[job.config]) {
				upsert(state, { id: job.id, config: job.config, status: 'error', note: prepared.editErrors[job.config] });
				anyFailed = true;
				known.attempts += 1;
				save(job.spec);
				console.log(`${job.spec} ${job.id} error: ${prepared.editErrors[job.config]}`);
				return { costUsd: 0 };
			}
			const context = { exec, spec: prepared.spec, options, baseSha: prepared.baseSha, evalId: prepared.evalId, evalDir: prepared.evalDir, image: prepared.image, opencodeVersion: prepared.versions.opencode, mirror: prepared.mirror, imageId: prepared.imageId, signal: controller.signal };
			// The baseline is the status right before this run, so an edit of the user between two runs never counts.
			const statusBefore = await sourceStatus(exec, prepared.spec.task.repo);
			const { record, failed, transient } = await runOne(context, { id: job.id, config, index: job.index });
			// An agent that writes outside its clone could write anywhere. The campaign stops at the first sign.
			const statusNow = record.status === 'interrupted' ? statusBefore : await sourceStatus(exec, prepared.spec.task.repo);
			// A window that changed stays: a clean window of a run that ends later must not hide it from the warning.
			const kept = windows.get(prepared.spec.task.repo);
			if (!kept || kept.before === kept.after) windows.set(prepared.spec.task.repo, { before: statusBefore, after: statusNow });
			if (statusNow !== statusBefore) {
				record.status = 'error';
				const change = changeNote(statusBefore, statusNow);
				record.note = `the agent changed the working tree of ${prepared.spec.task.repo} (${change})${record.note ? `; ${record.note}` : ''}`.slice(0, 300);
				console.error(`${job.spec} ${job.id}: the agent changed the working tree of ${prepared.spec.task.repo} (${change}). The campaign stops. Check \`git status\` there.`);
				fatal = true;
				controller.abort();
			}
			const costUsd = record.status === 'interrupted' ? 0 : spentBy(record, prepared.spec.budget.perRunUsd);
			known.attempts += 1;
			known.costUsd += costUsd;
			state.spent += costUsd;
			if (typeof record.cliCostUsd === 'number') state.costs.push(record.cliCostUsd);
			anyFailed ||= failed;
			upsert(state, record);
			save(job.spec);
			writeCampaign('running');
			finished += 1;
			console.log(`[${finished}/${planned.length}] ${job.spec} ${job.id} ${record.status}${transient ? ' (transient)' : ''}, check ${record.acceptance?.passed ? 'passed' : 'failed'}, ${record.metrics?.cost ?? '?'} $, ${record.wallSec ?? '?'} s`);
			checkStop();
			return { costUsd, transient: transient && !fatal, interrupted: record.status === 'interrupted' };
		}
	}));

	const stopTimer = setInterval(checkStop, 1000);
	checkStop();
	const results = await schedule(jobs, { concurrency: campaign.concurrency, budgetUsd: campaign.budget.usd - spentBefore, retries: campaign.retries, backoffMs, signal: stopper.signal });
	clearInterval(stopTimer);
	// A run that never started has no record yet. The eval keeps it, so a reader sees what the campaign planned.
	for (const [position, result] of results.entries()) {
		const job = planned[position];
		const state = states.get(job.spec)!;
		if (result.attempts > 0 || state.runs.some((run) => run.id === job.id)) continue;
		if (result.status === 'budget') upsert(state, { id: job.id, config: job.config, status: 'skipped', note: BUDGET_NOTE });
		else upsert(state, { id: job.id, config: job.config, status: 'interrupted', note: 'interrupted before the start' });
	}
	const budgetStopped = results.filter((result) => result.status === 'budget').length;
	if (budgetStopped > 0) console.log(`${budgetStopped} runs not started: ${BUDGET_NOTE}.`);
	for (const name of states.keys()) save(name);
	const interrupted = controller.signal.aborted;
	// A stop that came during the last run left nothing out: the campaign is done.
	const stopped = !interrupted && stopper.signal.aborted && results.some((result) => result.status === 'interrupted');

	// One status per repo, taken after the runs: a change after it comes from the graders.
	const repos = [...new Set([...states.values()].map((state) => state.prepared.spec.task.repo))];
	const afterRuns = new Map<string, string>();
	for (const repo of repos) afterRuns.set(repo, windows.get(repo)?.after ?? (await sourceStatus(exec, repo)));
	// The graders come after the runs and share one budget. An interrupted campaign skips them: eval-runner/grade.ts runs them later.
	if (!interrupted && !cli.noGrade) {
		const guarded: Exec = (command, args, execOptions) => exec(command, args, { ...execOptions, signal: controller.signal });
		for (const state of states.values()) {
			const { prepared } = state;
			if (!prepared.spec.graders) continue;
			const left = campaign.budget.gradersUsd === undefined ? prepared.spec.budget.gradersUsd : Math.max(0, campaign.budget.gradersUsd - gradersSpent);
			const spec = { ...prepared.spec, budget: { ...prepared.spec.budget, ...(left === undefined ? {} : { gradersUsd: left }) } };
			const { spentUsd } = await gradeRuns({ evalId: prepared.evalId, evalDir: prepared.evalDir, baseSha: prepared.baseSha, spec, runs: state.runs, mirror: prepared.mirror, imageId: prepared.imageId }, { exec: guarded, docker: options.docker });
			gradersSpent += spentUsd;
			saveEval(prepared, state.runs, state.spent, state.replaced);
		}
	}

	try {
		report = buildReport([...states.values()].map((state) => ({ name: state.prepared.spec.name, runs: state.runs, spec: state.prepared.spec, baseSha: state.prepared.baseSha })), { reference: campaign.reference });
		console.log(`\n${renderReport(report)}`);
	} catch (error) {
		console.log(`No report: ${(error as Error).message}`);
	}
	writeCampaign(interrupted || stopped ? 'interrupted' : 'done');
	for (const state of states.values()) {
		try {
			rmdirSync(join(tmpdir(), 'eval-runner', state.prepared.evalId));
		} catch {
			// Kept clones, or already gone.
		}
	}
	// One warning per repo, not per spec.
	for (const repo of repos) {
		const warning = treeWarning(repo, { before: windows.get(repo)?.before ?? afterRuns.get(repo)!, afterRuns: afterRuns.get(repo)!, final: await sourceStatus(exec, repo) });
		if (warning) console.error(warning);
	}
	console.log(`Spent ${dollars(totalSpent())} $${gradersSpent > 0 ? `, graders ${dollars(gradersSpent)} $` : ''}. Results in ${campaignDir}`);
	if ((interrupted || stopped) && !fatal) console.log(`Interrupted. Run again with: --resume ${campaignDir}`);
	return fatal ? 1 : interrupted || stopped ? 130 : anyFailed ? 1 : 0;
}

function readEvalSpent(evalDir: string): number | undefined {
	try {
		return JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8')).spent;
	} catch {
		return undefined;
	}
}

if (import.meta.main) {
	const controller = new AbortController();
	let presses = 0;
	const onSignal = () => {
		presses += 1;
		if (presses === 1) {
			console.error('\nStopping: queued runs do not start, running runs are killed. Press Ctrl-C again to exit at once.');
			controller.abort();
		} else {
			// The agents run detached, so they would outlive the runner.
			killLiveGroups();
			// A killed Docker client leaves its container.
			removeLiveContainers();
			process.exit(130);
		}
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);
	process.exitCode = await runCampaign(process.argv.slice(2), realExec, { signal: controller.signal, startedAt: performance.timeOrigin });
}
