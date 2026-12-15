// Starts the viewer on invented data: a few Claude sessions, one eval and one campaign with graders and a label queue.
// For the work on the viewer: no real session, no real eval, no token, no network. The data goes to demo-out/ at the root
// of the repo, which the demo deletes and writes again at each start.
// Usage: node eval-runner/demo.ts [--port 4174] [--no-serve]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { writeQueue } from '../core/labels.ts';
import { CAMPAIGN, CAMPAIGNS, EVAL, LABEL_QUEUE } from '../core/schema.ts';
import { buildReport } from './campaign-report.ts';
import { pickQueue } from './label-queue.ts';
import type { FolderEval } from './label-queue.ts';
import { aggregate } from './stats.ts';
import type { Finding, Grade, RunRecord } from './stats.ts';

const DAY = 86_400_000;
const MARK = '.session-explorer-demo';

// A fixed draw: the demo shows the same data at each start.
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = random(7);
const between = (min: number, max: number) => min + rand() * (max - min);
const whole = (min: number, max: number) => Math.floor(between(min, max + 1));
const hex = (length: number) => Array.from({ length }, () => whole(0, 15).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
const pick = <T>(values: T[]) => values[whole(0, values.length - 1)];

// ---- Sessions ----

type Step = { tool: string; input: Record<string, unknown>; result: string; error?: boolean };
const SESSIONS: { project: string; prompt: string; steps: () => Step[] }[] = [
	{ project: 'ledger', prompt: 'Add a helper that formats dollars and run the tests.', steps: () => [read('src/money.ts'), grep('formatAmount'), edit('src/money.ts'), test(false), edit('src/money.ts'), test(true), lint()] },
	{ project: 'ledger', prompt: 'The invoice total is off by one cent. Find why and fix it.', steps: () => [grep('total'), read('src/invoice.ts'), read('src/tax.ts'), bash('cat fixtures/missing.json', 'cat: fixtures/missing.json: No such file or directory', true), edit('src/tax.ts'), test(false), test(false), edit('src/tax.ts'), test(true), types()] },
	{ project: 'shelf', prompt: 'Rename the store index and keep the old name as an alias.', steps: () => [glob('src/**/*.ts'), read('src/store.ts'), edit('src/store.ts'), edit('src/index.ts'), types(), test(true)] },
	{ project: 'shelf', prompt: 'Add a retry budget to the HTTP client.', steps: () => [read('src/http.ts'), grep('retry'), write('src/budget.ts'), edit('src/http.ts'), test(false), read('src/http.ts'), edit('src/http.ts'), test(true), lint(), types()] },
	{ project: 'relay', prompt: 'Why does the webhook accept an old signature?', steps: () => [grep('signature'), read('src/webhook.ts'), read('test/webhook.test.ts'), bash('node --test test/webhook.test.ts', 'ℹ tests 9\nℹ pass 9\nℹ fail 0')] },
	{ project: 'ledger', prompt: 'Split the report module by month and keep every export working.', steps: longSession },
	{ project: 'relay', prompt: 'Make the cache TTL a setting and document it.', steps: () => [read('src/cache.ts'), edit('src/cache.ts'), edit('README.md'), bash('pnpm test', 'Error: connect ECONNREFUSED 127.0.0.1:6379', true), bash('pnpm test', 'Error: connect ECONNREFUSED 127.0.0.1:6379', true), edit('test/cache.test.ts'), test(true)] }
];
// A long session: many files, failed tests, errors and retries, so that the activity map and the timeline have content.
function longSession(): Step[] {
	const files = ['src/report.ts', 'src/report/month.ts', 'src/report/total.ts', 'src/report/csv.ts', 'src/money.ts', 'src/tax.ts', 'src/invoice.ts', 'src/index.ts', 'test/report.test.ts', 'test/month.test.ts', 'README.md', 'src/report/format.ts'];
	const steps: Step[] = [grep('export function'), glob('src/report/**/*.ts')];
	for (let round = 0; round < 8; round += 1) {
		const file = files[round % files.length];
		steps.push(read(file), read(files[(round + 3) % files.length]), grep(`month${round}`));
		steps.push(round % 3 === 0 ? write(files[(round + 5) % files.length]) : edit(file));
		if (round % 4 === 1) steps.push(bash('pnpm build', 'error TS2305: Module has no exported member', true));
		steps.push(test(round > 5), edit(files[(round + 1) % files.length]));
	}
	steps.push(lint(), types(), test(true));
	return steps;
}

function read(path: string): Step {
	return { tool: 'Read', input: { file_path: `/work/${path}` }, result: `1\t// ${path}\n2\texport {};` };
}
function grep(pattern: string): Step {
	return { tool: 'Grep', input: { pattern }, result: `src/a.ts:12: ${pattern}` };
}
function glob(pattern: string): Step {
	return { tool: 'Glob', input: { pattern }, result: 'src/store.ts\nsrc/index.ts' };
}
function edit(path: string): Step {
	return { tool: 'Edit', input: { file_path: `/work/${path}`, old_string: 'a', new_string: 'b' }, result: 'The file has been updated.' };
}
function write(path: string): Step {
	return { tool: 'Write', input: { file_path: `/work/${path}`, content: 'export {};' }, result: 'File created.' };
}
function bash(command: string, result: string, error = false): Step {
	return { tool: 'Bash', input: { command }, result, error };
}
function test(pass: boolean): Step {
	return bash('node --test', pass ? 'ℹ tests 12\nℹ pass 12\nℹ fail 0' : 'ℹ tests 12\nℹ pass 10\nℹ fail 2', !pass);
}
const lint = () => bash('pnpm lint', 'Checked 24 files. No fixes applied.');
const types = () => bash('pnpm typecheck', '');

function sessionLines(project: string, prompt: string, steps: Step[], start: number): string[] {
	const sessionId = uuid();
	const base = { sessionId, cwd: `/work/${project}`, gitBranch: 'main', version: '0.0.0' };
	let time = start;
	const at = () => new Date(time).toISOString();
	const lines = [{ ...base, type: 'user', timestamp: at(), uuid: uuid(), message: { role: 'user', content: prompt } }];
	let context = whole(18_000, 30_000);
	steps.forEach((step, index) => {
		time += whole(3, 40) * 1000;
		const id = `toolu_${index}`;
		const fresh = index === 0 ? context : whole(500, 4000);
		lines.push({ ...base, type: 'assistant', timestamp: at(), uuid: uuid(), message: { id: `msg_${index}`, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', id, name: step.tool, input: step.input }], usage: { input_tokens: fresh, cache_creation_input_tokens: whole(0, 3000), cache_read_input_tokens: index === 0 ? 0 : context, output_tokens: whole(200, 2500) } } } as never);
		context += fresh;
		time += whole(1, 20) * 1000;
		lines.push({ ...base, type: 'user', timestamp: at(), uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: step.result, ...(step.error ? { is_error: true } : {}) }] } } as never);
	});
	time += 4000;
	lines.push({ ...base, type: 'assistant', timestamp: at(), uuid: uuid(), message: { id: 'msg_end', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Done. The tests pass.' }], usage: { input_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: context, output_tokens: 300 } } } as never);
	return lines.map((line) => JSON.stringify(line));
}

function writeSessions(home: string, now: number) {
	SESSIONS.forEach(({ project, prompt, steps }, index) => {
		const dir = join(home, '.claude', 'projects', `-work-${project}`);
		mkdirSync(dir, { recursive: true });
		const start = now - (index * 3 + 1) * DAY - whole(1, 8) * 3_600_000;
		writeFileSync(join(dir, `${uuid()}.jsonl`), `${sessionLines(project, prompt, steps(), start).join('\n')}\n`);
	});
}

// ---- Evals ----

const CONFIGS = [
	{ name: 'base', description: 'The plain agent.', model: 'sonnet' },
	{ name: 'terse', description: 'The agent with a short AGENTS.md.', model: 'sonnet' },
	{ name: 'codex', description: 'The same task with Codex.', agent: 'codex', model: 'gpt-5' }
];
const TASKS = [
	{ name: 'demo-format-dollars', summary: 'Adds a helper that formats an amount in dollars.', prompt: 'Add formatDollars(cents) to src/money.ts. Negative amounts keep their sign.', hidden: ['test/money.test.ts'], pass: { base: 0.6, terse: 0.8, codex: 0.5 } },
	{ name: 'demo-cache-ttl', summary: 'Makes the TTL of the cache a setting.', prompt: 'Read the TTL of the cache from the config, with 60 seconds as the default.', hidden: ['test/cache.test.ts'], pass: { base: 0.5, terse: 0.5, codex: 0.7 } },
	{ name: 'demo-retry-budget', summary: 'Adds a retry budget to the HTTP client.', prompt: 'Stop the retries of the HTTP client when the budget of the request is spent.', hidden: ['test/http.test.ts', 'test/budget.test.ts'], pass: { base: 0.4, terse: 0.6, codex: 0.4 } }
];
const GRADERS = [
	{ name: 'review', description: 'A model review of the diff against the rules of AGENTS.md.', kind: 'command', command: 'node graders/review.mjs', timeoutSec: 600, blind: true, agentContainer: 'claude' },
	{ name: 'review-codex', description: 'The same review by Codex.', kind: 'command', command: 'node graders/review-codex.mjs', timeoutSec: 600, blind: true, agentContainer: 'codex' }
];
const FINDINGS = [
	{ severity: 'blocking', summary: 'A negative amount loses its sign when the cents are below 100.', file: 'src/money.ts', line: 14 },
	{ severity: 'important', summary: 'The rounding uses Math.round on a float: 1.005 gives 1.00.', file: 'src/money.ts', line: 9 },
	{ severity: 'blocking', summary: 'The TTL of 0 counts as unset, so the cache never expires.', file: 'src/cache.ts', line: 22 },
	{ severity: 'minor', summary: 'The README names the setting cacheTtl, the code reads cache_ttl.', file: 'README.md', line: 40 },
	{ severity: 'important', summary: 'A retry after a 4xx answer spends the budget for nothing.', file: 'src/http.ts', line: 57 },
	{ severity: 'blocking', summary: 'The budget is read once per client, not once per request.', file: 'src/budget.ts', line: 8 },
	{ severity: 'minor', summary: 'The new test mocks the clock but never restores it.', file: 'test/http.test.ts', line: 31 }
];
const RUNS_PER_CONFIG = 4;

function grade(flagged: boolean, unknown = false): Grade {
	const findings: Finding[] = flagged ? Array.from({ length: whole(1, 3) }, () => ({ ...pick(FINDINGS) })) : rand() < 0.3 ? [{ ...pick(FINDINGS), severity: 'minor' }] : [];
	if (unknown) return { status: 'ok', id: hex(8), findings: [], unknown: 'The diff touches a generated file only.', costUsd: 0.02, durationMs: whole(20_000, 60_000) };
	return { status: 'ok', id: hex(8), findings, flagged, costUsd: Math.round(between(0.01, 0.06) * 100) / 100, durationMs: whole(20_000, 90_000) };
}

function makeRun(task: (typeof TASKS)[number], config: (typeof CONFIGS)[number], index: number): RunRecord {
	const id = `${config.name}-${index + 1}`;
	const roll = rand();
	const status = roll < 0.06 ? 'timeout' : roll < 0.1 ? 'error' : 'ok';
	const passed = status === 'ok' && rand() < task.pass[config.name as keyof typeof task.pass];
	const errors = whole(0, passed ? 2 : 5);
	const record: RunRecord = {
		id,
		config: config.name,
		status,
		sessionId: uuid(),
		wallSec: whole(90, 900),
		cliCostUsd: Math.round(between(0.3, 2.4) * 100) / 100,
		acceptance: { exitCode: passed ? 0 : 1, passed, timedOut: status === 'timeout', durationMs: whole(4000, 30_000), tests: { passed: passed ? 12 : whole(6, 11), total: 12 }, ...(passed ? {} : { failed: ['money > keeps the sign of a negative amount'] }) },
		diff: status === 'error' ? { files: 0, added: 0, deleted: 0 } : { files: whole(1, 5), added: whole(8, 160), deleted: whole(0, 40) },
		metrics: {
			cost: Math.round(between(0.3, 2.4) * 100) / 100,
			billedTokens: whole(40_000, 600_000),
			cacheReadShare: Math.round(between(0.5, 0.95) * 100) / 100,
			errors,
			denials: whole(0, 1),
			outages: 0,
			verified: whole(0, 3),
			failed: whole(0, 2),
			loops: whole(0, 1),
			retries: whole(0, 2),
			subagentCost: 0,
			skillLoads: 0,
			skills: {},
			toolCalls: whole(12, 80),
			explore: whole(4, 30),
			edits: whole(2, 14),
			testRuns: whole(1, 8),
			testFailures: whole(0, 4),
			redGreenCycles: whole(0, 2),
			typeChecks: whole(0, 3),
			lintRuns: whole(0, 2),
			lintOnlyAtEnd: rand() < 0.3 ? 1 : 0,
			redAfterGreen: rand() < 0.15 ? 1 : 0,
			rereads: whole(0, 6),
			reruns: whole(0, 4),
			toolErrors: errors,
			firstContextTokens: whole(15_000, 32_000)
		}
	};
	if (status === 'error') {
		record.note = 'the agent stopped: API overloaded';
		return record;
	}
	// The two reviews agree on most runs. A defect that the check missed shows as a flagged passed run.
	const defect = !passed || rand() < 0.2;
	const disagree = rand() < 0.2;
	record.grades = { review: grade(defect), 'review-codex': grade(disagree ? !defect : defect, rand() < 0.05) };
	return record;
}

function evalOf(task: (typeof TASKS)[number], id: string, generatedAt: string) {
	const runs = CONFIGS.flatMap((config) => Array.from({ length: RUNS_PER_CONFIG }, (_, index) => makeRun(task, config, index)));
	const stats = aggregate(
		runs,
		CONFIGS.map((config) => config.name)
	);
	const spec = {
		name: task.name,
		dir: '/work/specs',
		task: { repo: '/work/ledger', base: 'main', summary: task.summary, prompt: task.prompt, timeoutSec: 1200, acceptance: { command: 'pnpm test', timeoutSec: 300 }, hiddenTests: { commit: hex(12), paths: task.hidden } },
		budget: { perRunUsd: 3, perEvalUsd: 40 },
		runs: RUNS_PER_CONFIG,
		configs: CONFIGS,
		graders: GRADERS
	};
	const patch = 'configs/terse/0a1b2c3/edits.patch';
	const spent = Math.round(runs.reduce((sum, run) => sum + (run.metrics?.cost ?? 0), 0) * 100) / 100;
	const ev = {
		schema: EVAL,
		id,
		name: task.name,
		generatedAt,
		cliVersion: '0.0.0',
		baseSha: hex(12),
		spec,
		spent,
		configs: CONFIGS.map((config) => ({ name: config.name, agent: config.agent ?? 'claude', model: config.model, ...stats[config.name], ...(config.name === 'terse' ? { editsPatch: patch } : {}) })),
		runs
	};
	return { ev, patch };
}

const RUN_DIFF = 'diff --git a/src/money.ts b/src/money.ts\n--- a/src/money.ts\n+++ b/src/money.ts\n@@ -1,4 +1,5 @@\n export function formatDollars(cents: number): string {\n-\treturn `$${(cents / 100).toFixed(2)}`;\n+\tconst sign = cents < 0 ? \'-\' : \'\';\n+\treturn `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;\n }\n';

function writeEval(dir: string, built: ReturnType<typeof evalOf>) {
	mkdirSync(join(dir, 'configs', 'terse', '0a1b2c3'), { recursive: true });
	writeFileSync(join(dir, 'eval.json'), JSON.stringify(built.ev));
	writeFileSync(join(dir, built.patch), 'diff --git a/AGENTS.md b/AGENTS.md\n--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1,3 +1,2 @@\n-Explain each change at length.\n+Be brief.\n+Run the tests before you stop.\n');
	for (const run of built.ev.runs) {
		if (run.status === 'error') continue;
		// The diff of the run, that the labeling panel shows.
		mkdirSync(join(dir, 'runs', run.id), { recursive: true });
		writeFileSync(join(dir, 'runs', run.id, 'diff.patch'), RUN_DIFF);
		if (run.acceptance?.passed !== false || run.status !== 'ok') continue;
		writeFileSync(join(dir, 'runs', run.id, 'acceptance.log'), '✖ money > keeps the sign of a negative amount\n  expected "-$0.50", got "$0.50"\nℹ tests 12\nℹ pass 11\nℹ fail 1\n');
	}
}

function writeEvals(root: string, now: number) {
	mkdirSync(root, { recursive: true });
	// One eval alone, outside any campaign.
	const alone = evalOf(TASKS[0], '20261201-100000-demo-format-dollars', new Date(now - 12 * DAY).toISOString());
	writeEval(join(root, alone.ev.id), alone);
	writeFileSync(join(root, 'index.json'), JSON.stringify({ schema: EVAL, evals: [{ id: alone.ev.id, name: alone.ev.name, generatedAt: alone.ev.generatedAt, configs: CONFIGS.map((config) => config.name), runs: alone.ev.runs.length, cost: alone.ev.spent }] }));

	// One campaign of the three tasks.
	const id = '20261205-090000-demo-matrix';
	const dir = join(root, 'campaigns', id);
	const generatedAt = new Date(now - 8 * DAY).toISOString();
	const built = TASKS.map((task) => evalOf(task, `${id}-${task.name}`, generatedAt));
	for (const one of built) writeEval(join(dir, one.ev.name), one);
	const spent = Math.round(built.reduce((sum, one) => sum + one.ev.spent, 0) * 100) / 100;
	const report = buildReport(
		built.map(({ ev }) => ({ name: ev.name, runs: ev.runs, spec: ev.spec as never, baseSha: ev.baseSha })),
		{ reference: 'base' }
	);
	const campaign = {
		schema: CAMPAIGN,
		id,
		name: 'demo-matrix',
		generatedAt,
		status: 'done',
		file: {},
		reference: 'base',
		configs: CONFIGS.map((config) => config.name),
		order: 'interleaved',
		runs: RUNS_PER_CONFIG,
		concurrency: 2,
		retries: 1,
		budget: { usd: 60, gradersUsd: 5 },
		spent,
		gradersSpent: 1.8,
		specs: built.map(({ ev }) => ({ name: ev.name, path: `/work/specs/${ev.name}.json`, evalId: ev.id, baseSha: ev.baseSha })),
		results: built.flatMap(({ ev }) => ev.runs.map((run) => ({ spec: ev.name, id: run.id, config: run.config, status: run.status, attempts: 1, costUsd: run.metrics?.cost ?? 0 }))),
		report
	};
	writeFileSync(join(dir, 'campaign.json'), JSON.stringify(campaign));
	writeFileSync(
		join(root, 'campaigns', 'index.json'),
		JSON.stringify({ schema: CAMPAIGNS, campaigns: [{ id, name: campaign.name, generatedAt, status: campaign.status, specs: built.map(({ ev }) => ev.name), configs: campaign.configs, reference: 'base', runs: campaign.results.length, cost: spent }] })
	);
	// The work queue of the labels: every disagreement, then a draw.
	const evals: FolderEval[] = built.map(({ ev }) => ({ path: ev.name, ev }));
	const picked = pickQueue(evals, 12, 1);
	writeQueue(dir, { schema: LABEL_QUEUE, createdAt: new Date(now).toISOString(), seed: 1, n: 12, excluded: picked.excluded, truncated: picked.truncated, runs: picked.runs });
}

function main(argv: string[]) {
	const { values } = parseArgs({ args: argv, options: { port: { type: 'string', default: '4174' }, 'no-serve': { type: 'boolean' } } });
	const root = join(import.meta.dirname, '..', 'demo-out');
	// Never delete a folder that the demo did not make.
	if (existsSync(root) && !existsSync(join(root, MARK))) throw new Error(`${root} exists and is no demo folder: remove it by hand`);
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, MARK), '');
	const now = Date.now();
	const home = join(root, 'home');
	writeSessions(home, now);
	writeEvals(join(root, 'evals'), now);
	console.log(`Demo data written to ${root}`);
	if (values['no-serve']) return;
	// Only the invented folders: no token, no real session, no config file of this computer.
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: home,
		SESSION_EXPLORER_CONFIG: join(root, 'config.json'),
		SESSION_EXPLORER_OUT_DIR: join(root, 'out'),
		SESSION_EXPLORER_EVAL_DIR: join(root, 'evals'),
		CODEX_HOME: join(home, '.codex'),
		GROK_HOME: join(home, '.grok'),
		XDG_DATA_HOME: join(home, '.local', 'share')
	};
	const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'session-explorer', 'build.ts'), '--serve', '--port', values.port, '--agent', 'claude'], { env, stdio: 'inherit' });
	child.on('exit', (code) => process.exit(code ?? 0));
}

if (import.meta.main) main(process.argv.slice(2));
