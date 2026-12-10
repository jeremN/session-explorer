// Grades the diff of each run with the graders of the spec, after the eval. The acceptance check says pass or fail; a
// grader says what is wrong with a change that passed.
// A command grader is a process. It gets a new clone of the change (the base, the setup files of the config, the setup
// command, diff.patch) and prints its findings as JSON. Blind, it never sees the config name or the run id: the clone,
// the copy of the patch and the environment name only a random grade id. With samples, the command runs that many times
// in the same clone, and the grade merges the samples to one verdict, `flagged`. A pattern grader reads the added lines
// of diff.patch, with no clone and no process.
// Usage: node eval-runner/grade.ts <evalDir> [--graders <name>[,<name>]] [--runs <id>[,<id>]] [--spec <spec.json>] [--force] [--docker P]
//   --spec takes the graders, budget.gradersUsd and task.container of that spec. It must name the same task: same repo, base and prompt.
//   --force runs every grader again, even when the grade cache holds its result.
// Exit codes: 0 done, 1 a grade has the status error, 2 invalid arguments.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { checkImage, runUntrusted, stopOnSignal, trackCleanup, trackContainer } from './check-container.ts';
import type { ContainerCall, UntrustedResult } from './check-container.ts';
import { refuseHardLinks } from './check.ts';
import { setupFiles } from './command.ts';
import { CLAUDE_CONTAINER_ENV, CLAUDE_TOKEN_ENV, allowedHosts, claudeToken, containerHome, containerize, imageProblem, imageTag, networkOf, removeContainer, startNetwork, stopNetwork } from './container.ts';
import type { Network } from './container.ts';
import { realExec } from './exec.ts';
import type { Exec } from './exec.ts';
import { redactText } from './leak.ts';
import { prepareMirror } from './mirror.ts';
import { loadSpec } from './spec.ts';
import type { CommandGrader, Config, Grader, GraderAgent, GraderMerge, PatternGrader, Spec } from './spec.ts';
import { gradeStats, median } from './stats.ts';
import type { Finding, Grade, GradeSample, RunRecord } from './stats.ts';
import { rebuildRun, removeWorkspace } from './workspace.ts';
import { isObject } from '../core/guards.ts';

const USAGE = 'Usage: node eval-runner/grade.ts <evalDir> [--graders <name>[,<name>]] [--runs <id>[,<id>]] [--spec <spec.json>] [--force] [--docker P]';
// Bump it when a grader gets a different input for the same diff.
const SCHEMA = 'eval-runner-grade/v1';
// A run that stopped on an error or the budget, or never started, has no change worth a grade.
const GRADED: ReadonlySet<RunRecord['status']> = new Set(['ok', 'timeout']);
const SUMMARY_MAX = 200;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const dollars = (value: number) => Math.round(value * 100) / 100;
const micro = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

type Section = { path?: string; deleted: boolean; header: boolean };
type AddedLine = { file: string; line: number; text: string };

// The files that a patch changes, and its added lines with their line number in the new file. The hunk counts tell
// an added line `++i` (`+++i` in the patch) from a file header. A deleted file (`+++ /dev/null`) changes no path.
export function parsePatch(patch: string): { files: string[]; added: AddedLine[] } {
	const sections: Section[] = [];
	const added: AddedLine[] = [];
	let current: Section | undefined;
	let oldLeft = 0;
	let newLeft = 0;
	let line = 0;
	const unquote = (path: string) => (path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path);
	for (const text of patch.split('\n')) {
		if (oldLeft > 0 || newLeft > 0) {
			if (text.startsWith('\\')) continue;
			if (text.startsWith('+')) {
				if (current?.path) added.push({ file: current.path, line, text: text.slice(1) });
				line += 1;
				newLeft -= 1;
			} else if (text.startsWith('-')) oldLeft -= 1;
			else {
				line += 1;
				oldLeft -= 1;
				newLeft -= 1;
			}
			continue;
		}
		const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
		if (hunk) {
			oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
			line = Number(hunk[2]);
			newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
			continue;
		}
		const header = /^diff --git (?:"?a\/.*"?) "?b\/(.*?)"?$/.exec(text);
		if (header) {
			current = { path: header[1], deleted: false, header: false };
			sections.push(current);
		} else if (text.startsWith('deleted file mode') && current) current.deleted = true;
		else if (text.startsWith('+++ ')) {
			// A plain unified diff has no `diff --git` line: its `+++` line starts the file.
			if (!current || current.header) {
				current = { deleted: false, header: false };
				sections.push(current);
			}
			current.header = true;
			const path = unquote(text.slice(4).replace(/\t.*$/, ''));
			if (path === '/dev/null') current.deleted = true;
			else current.path = path.replace(/^b\//, '');
		}
	}
	return { files: sections.flatMap((section) => (section.deleted || !section.path ? [] : [section.path])), added };
}

// One finding per rule and added line. A require rule gives one finding when no changed file matches its paths.
export function patternFindings(grader: PatternGrader, patch: string): Finding[] {
	const { files, added } = parsePatch(patch);
	const rules = grader.rules.map((rule) => ({ rule, pattern: new RegExp(rule.pattern), paths: rule.paths === undefined ? undefined : new RegExp(rule.paths) }));
	const findings: Finding[] = [];
	for (const { file, line, text } of added) {
		for (const { rule, pattern, paths } of rules) {
			if (paths && !paths.test(file)) continue;
			if (pattern.test(text)) findings.push({ severity: rule.severity, rule: rule.name, file, line, summary: text.trim().slice(0, SUMMARY_MAX) });
		}
	}
	for (const required of grader.require) {
		const paths = new RegExp(required.paths);
		if (!files.some((file) => paths.test(file))) findings.push({ severity: required.severity, rule: required.name, summary: `no changed file matches ${required.paths}` });
	}
	return findings;
}

// The stdout of a command grader: { findings: [{ severity, summary, file?, line?, rule? }], verdict?, reason?, costUsd? }.
// Other fields are dropped. A string is the reason the output is refused. `verdict: "unknown"` with a `reason` tells that
// the grader cannot judge the diff. A finding is a decision: with one finding or more, the unknown is dropped.
export function graderOutput(stdout: string): { findings: Finding[]; unknown?: string; costUsd?: number } | string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return 'stdout is not valid JSON';
	}
	if (!isObject(parsed) || !Array.isArray(parsed.findings)) return 'stdout has no findings array';
	const findings: Finding[] = [];
	for (const [index, raw] of parsed.findings.entries()) {
		const problem = `findings[${index}]`;
		if (!isObject(raw) || typeof raw.severity !== 'string' || raw.severity === '' || typeof raw.summary !== 'string') return `${problem} needs a severity and a summary`;
		if (raw.file !== undefined && typeof raw.file !== 'string') return `${problem}.file must be a string`;
		if (raw.line !== undefined && !(Number.isInteger(raw.line) && (raw.line as number) >= 0)) return `${problem}.line must be a line number`;
		if (raw.rule !== undefined && typeof raw.rule !== 'string') return `${problem}.rule must be a string`;
		findings.push({ severity: raw.severity, summary: raw.summary, ...(raw.file === undefined ? {} : { file: raw.file as string }), ...(raw.line === undefined ? {} : { line: raw.line as number }), ...(raw.rule === undefined ? {} : { rule: raw.rule as string }) });
	}
	if (parsed.verdict !== undefined && parsed.verdict !== 'unknown') return 'verdict must be "unknown" or absent: the findings give the other verdicts';
	const reason = parsed.reason;
	if (parsed.verdict === 'unknown' && !(typeof reason === 'string' && reason.trim())) return 'a verdict unknown needs a reason: a string that tells why the grader cannot judge';
	const unknown = parsed.verdict === 'unknown' && findings.length === 0 ? { unknown: (reason as string).trim().slice(0, SUMMARY_MAX) } : {};
	const cost = parsed.costUsd;
	if (cost !== undefined && !(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)) return 'costUsd must be a number of 0 or more';
	return { findings, ...unknown, ...(cost === undefined ? {} : { costUsd: cost }) };
}

// What a grade pass needs. `runs` are the records it changes: each gets `grades[<grader>]`.
// `agentImage`: the tag of the agent image, for the graders with `agentContainer`.
export type GradeTarget = { evalId: string; evalDir: string; baseSha: string; spec: { dir: string; task: Spec['task']; configs: Config[]; budget?: Partial<Spec['budget']>; graders?: Grader[] }; runs: RunRecord[]; mirror?: string; imageId?: string; agentImage?: string };
export type GradeOptions = { exec?: Exec; graders?: string[]; runs?: string[]; force?: boolean; docker?: string };

const GRADERS_DIR = join(import.meta.dirname, 'graders');

const USER = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;

// What the graders with `agentContainer` need before the first grade: the agent image, and the login token for Claude.
// Returns the tag of the image, or the problem. There is no fallback to the host.
// The dry run of run.ts checks the token only: it needs no Docker.
export async function agentGraderProblem(exec: Exec, graders: Grader[], docker?: string, { image = true } = {}): Promise<{ agentImage?: string } | { problem: string }> {
	const agents = new Set(graders.flatMap((grader) => (grader.kind === 'command' && grader.agentContainer ? [grader.agentContainer] : [])));
	if (agents.size === 0) return {};
	if (agents.has('claude') && !claudeToken()) return { problem: `A grader with agentContainer "claude" needs ${CLAUDE_TOKEN_ENV}: run claude setup-token, then set the variable.` };
	const agentImage = imageTag();
	const problem = image ? await imageProblem(exec, agentImage, docker) : undefined;
	return problem ? { problem } : { agentImage };
}

// The images of the graders that run in a container. There is no fallback to the host.
async function imageOf(exec: Exec, target: GradeTarget, graders: Grader[], docker?: string): Promise<{ imageId?: string; agentImage?: string } | { problem: string }> {
	const agent = target.agentImage ? { agentImage: target.agentImage } : await agentGraderProblem(exec, graders, docker);
	if ('problem' in agent) return agent;
	const inside = graders.find((grader) => grader.kind === 'command' && grader.container);
	if (!inside) return { imageId: target.imageId, ...agent };
	const container = target.spec.task.container;
	if (!container) return { problem: `The grader ${inside.name} needs task.container, and the task has none. Pass --spec with a spec that has it.` };
	if (target.imageId) return { imageId: target.imageId, ...agent };
	const found = await checkImage(exec, container.image, docker);
	return 'problem' in found ? found : { imageId: found.id, ...agent };
}

// The diff of the run, or of the run it reuses from the run cache.
function patchOf(evalDir: string, run: RunRecord): string | undefined {
	const own = join(evalDir, 'runs', run.id, 'diff.patch');
	if (existsSync(own)) return own;
	const reused = run.cached && join(dirname(evalDir), run.cached.evalId, 'runs', run.cached.id, 'diff.patch');
	return reused && existsSync(reused) ? reused : undefined;
}

// The same seed gives the same order, so a second pass meets the runs in the order of the first.
function shuffle<T>(items: T[], seedText: string): T[] {
	let seed = Number.parseInt(sha(seedText).slice(0, 8), 16);
	const random = () => {
		// mulberry32
		seed = (seed + 0x6d2b79f5) | 0;
		let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	const result = [...items];
	for (let index = result.length - 1; index > 0; index--) {
		const other = Math.floor(random() * (index + 1));
		[result[index], result[other]] = [result[other], result[index]];
	}
	return result;
}

// A grade is reused when the grader would get the same thing again. A blind grader never sees the config. An open one
// does, so the config counts in its key. With one sample, `samples` and `merge` change nothing: they stay out of the
// key, so the key is the one of a grader without them.
// A description is a label: it stays out of the key, for the grader and for the config.
export function gradeKey(target: GradeTarget, grader: CommandGrader, diff: string, config: Config | undefined) {
	if (grader.container && (!target.spec.task.container || !target.imageId)) throw new Error(`the grader ${grader.name} needs task.container and the id of its image`);
	if (grader.agentContainer && !target.agentImage) throw new Error(`the grader ${grader.name} needs the agent image`);
	const { samples = 1, merge = 'majority', description: _description, ...rest } = grader;
	const { description: _label, ...configRest } = config ?? { name: '' };
	const definition = samples > 1 ? { ...rest, samples, merge } : rest;
	return sha(JSON.stringify({ schema: SCHEMA, baseSha: target.baseSha, diff: sha(diff), grader: definition, specDir: target.spec.dir, ...(grader.blind ? {} : { config: config ? configRest : null }), ...(grader.container ? { container: { ...target.spec.task.container, imageId: target.imageId } } : {}), ...(grader.agentContainer ? { agentImage: target.agentImage } : {}) }));
}

// The cost of the command grades in one pass of grade.ts, and its cap. The samples of a grade add to it one by one.
// `costs` holds the cost of every sample of the pass, all graders together.
type Budget = { spent: number; cap?: number; costs: number[] };

// A grade or a sample starts when the spent cost is under the cap and the estimate still fits. The estimate is the median
// cost of the samples that ran in this pass, and 0 before the first one. So the first one always starts under the cap.
function fits({ spent, cap, costs }: Budget): boolean {
	return cap === undefined || (spent < cap && spent + (costs.length ? median(costs) : 0) <= cap);
}
// What one sample of the command gave. `log` is its stdout and its stderr.
// `unknown`: the reason why an ok sample cannot judge the diff.
type SampleResult = { status: 'ok' | 'error' | 'timeout'; findings: Finding[]; unknown?: string; costUsd?: number; durationMs: number; note?: string; log: string };

// A grader in the agent image: the network and the home of its grade, and the container of this sample.
type AgentCall = { agent: GraderAgent; image: string; name: string; home: string; network: Network; mounts: string[]; docker: string };

// The model review of a grader with `agentContainer`. The clone is read-only, the proxy lets the API of the agent through
// only, and the home holds the login of the agent only. The token of Claude goes as a variable, never in the argv.
async function runInAgent(exec: Exec, grader: CommandGrader, clone: string, env: Record<string, string>, call: AgentCall): Promise<UntrustedResult> {
	const token = call.agent === 'claude' ? claudeToken() : undefined;
	const login = call.agent === 'claude' ? { ...CLAUDE_CONTAINER_ENV, ...(token ? { [CLAUDE_TOKEN_ENV]: token } : {}) } : {};
	const inner = { args: ['-c', grader.command], files: [], input: '', env: { ...env, ...login, EVAL_GRADER_CONTAINER: call.agent } };
	const docker = containerize(inner, 'sh', { image: call.image, name: call.name, clone, home: call.home, user: USER, network: call.network, readOnlyClone: true, mounts: call.mounts }, call.docker);
	const untrack = trackContainer(call.name, call.docker);
	try {
		const result = await exec(docker.command, docker.args, { env: docker.env, timeoutMs: grader.timeoutSec * 1000 });
		if (result.timedOut || result.aborted) return result;
		// Docker ends with 125 when the container never started.
		return result.code === 125 || result.code === null ? { ...result, infra: `docker run failed: ${result.stderr.trim().slice(-200)}` } : result;
	} finally {
		// The container holds the login. The exec of an aborted campaign starts nothing more, so the removal does not use it.
		await removeContainer(realExec, call.name, call.docker);
		untrack();
	}
}

// The values of the Codex login (auth.json of the private home) that a grader must not print: every string of 20
// characters or more. Codex can refresh the login during the grade, so the runner reads the file before and after.
function codexSecrets(home: string): string[] {
	try {
		const found: string[] = [];
		const walk = (value: unknown) => {
			if (typeof value === 'string' && value.length >= 20) found.push(value);
			else if (value && typeof value === 'object') for (const entry of Object.values(value)) walk(entry);
		};
		walk(JSON.parse(readFileSync(join(home, '.codex', 'auth.json'), 'utf8')));
		return found;
	} catch {
		return [];
	}
}

async function runSample(exec: Exec, grader: CommandGrader, cwd: string, env: Record<string, string>, container?: ContainerCall, agent?: AgentCall): Promise<SampleResult> {
	const started = Date.now();
	if (grader.container && !container) throw new Error(`the grader ${grader.name} does not run on the host`);
	if (grader.agentContainer && !agent) throw new Error(`the grader ${grader.name} does not run on the host`);
	const before = agent?.agent === 'codex' ? codexSecrets(agent.home) : [];
	let done = agent ? await runInAgent(exec, grader, cwd, env, agent) : await runUntrusted(exec, { command: grader.command, clone: cwd, env, timeoutMs: grader.timeoutSec * 1000, passEnv: grader.passEnv, container });
	// The review reads files in the container, and the login is in its environment (Claude) or its home (Codex). Where the
	// grader printed it, the login is replaced before anything is saved, and the sample is an error.
	const token = agent?.agent === 'claude' ? claudeToken() : undefined;
	const secrets = [...new Set([...(token ? [token] : []), ...before, ...(agent?.agent === 'codex' ? codexSecrets(agent.home) : [])])];
	let leaked = false;
	for (const secret of secrets) {
		if (!done.stdout.includes(secret) && !done.stderr.includes(secret)) continue;
		leaked = true;
		done = { ...done, stdout: redactText(done.stdout, secret), stderr: redactText(done.stderr, secret) };
	}
	const durationMs = Date.now() - started;
	const log = done.stdout + (done.stderr ? `\n[stderr]\n${done.stderr}` : '');
	if (leaked) return { status: 'error', findings: [], durationMs, note: agent?.agent === 'codex' ? 'the grader printed the Codex login: it is redacted. Renew it: codex login' : 'the grader printed the login token: the token is redacted. Renew it: claude setup-token', log };
	if (done.infra) return { status: 'error', findings: [], durationMs, note: done.infra, log };
	if (done.timedOut) return { status: 'timeout', findings: [], durationMs, note: `no result after ${grader.timeoutSec} s`, log };
	if (done.code !== 0) return { status: 'error', findings: [], durationMs, note: `exit code ${done.code}: ${done.note ?? errorLine(done.stderr)}`, log };
	const output = graderOutput(done.stdout);
	if (typeof output === 'string') return { status: 'error', findings: [], durationMs, note: output, log };
	return { status: 'ok', findings: output.findings, ...(output.unknown === undefined ? {} : { unknown: output.unknown }), ...(output.costUsd === undefined ? {} : { costUsd: output.costUsd }), durationMs, log };
}

// One grade from the samples that ran. The grade is ok when more than half of them are ok, else it takes the worst
// status: error before timeout. An ok sample that cannot judge does not vote. `union` flags the diff when one ok sample
// has a finding. Else the grade cannot judge when no more than half of the ok samples decide. Else `majority` flags the
// diff when more than half of the deciding samples have a finding.
// The line that names the error: a Node crash ends with its stack, so the end of stderr names only frames. The first line
// that names an error and is no stack frame wins, else the end of stderr. The log keeps the whole stderr.
function errorLine(stderr: string): string {
	const named = stderr.split('\n').find((line) => !/^\s+at /.test(line) && /\b[A-Z]?\w*Error\b|\berror:/i.test(line));
	return (named ?? stderr).trim().slice(-200);
}

function mergeSamples(results: SampleResult[], samples: number, merge: GraderMerge, id: string): Grade {
	if (samples === 1) {
		const [{ status, findings, unknown, costUsd, durationMs, note }] = results;
		if (status !== 'ok') return { status, id, findings: [], durationMs, note };
		return { status, id, findings, ...(unknown === undefined ? { flagged: findings.length > 0 } : { unknown }), ...(costUsd === undefined ? {} : { costUsd }), durationMs };
	}
	const ok = results.filter((result) => result.status === 'ok');
	const status = ok.length * 2 > results.length ? 'ok' : results.some((result) => result.status === 'error') ? 'error' : 'timeout';
	const withFindings = ok.filter((result) => result.findings.length > 0).length;
	const unsure = ok.filter((result) => result.unknown !== undefined);
	const deciding = ok.length - unsure.length;
	const unknown = status === 'ok' && !(merge === 'union' && withFindings > 0) && deciding * 2 <= ok.length ? `${unsure.length} of ${ok.length} ok samples cannot judge: ${unsure[0].unknown}` : undefined;
	const flagged = merge === 'union' ? withFindings > 0 : withFindings * 2 > deciding;
	const costs = results.flatMap((result) => (result.costUsd === undefined ? [] : [result.costUsd]));
	const summaries: GradeSample[] = results.map((result) => ({ status: result.status, findings: result.findings.length, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }), durationMs: result.durationMs, ...(result.note === undefined ? {} : { note: result.note }), ...(result.unknown === undefined ? {} : { unknown: true as const }) }));
	const stopped: GradeSample[] = Array.from({ length: samples - results.length }, () => ({ status: 'budget', findings: 0 }));
	const failed = results.findIndex((result) => result.status !== 'ok');
	const notes = [
		...(status === 'ok' ? [] : [`${ok.length} of ${results.length} samples ok, sample ${failed}: ${results[failed].note}`]),
		...(stopped.length ? [`${results.length} of ${samples} samples ran: the graders budget is spent`] : [])
	];
	return {
		status,
		id,
		findings: results.flatMap((result, sample) => result.findings.map((finding) => ({ ...finding, sample }))),
		...(status !== 'ok' ? {} : unknown === undefined ? { flagged } : { unknown }),
		samples: [...summaries, ...stopped],
		...(costs.length ? { costUsd: micro(costs.reduce((sum, cost) => sum + cost, 0)) } : {}),
		durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
		...(notes.length ? { note: notes.join('; ') } : {})
	};
}

// The samples of a grade share one clone and one grade id. EVAL_SAMPLE tells them apart. The budget stops the samples
// one by one: a sample does not start when its estimate does not fit the cap.
async function runCommand(exec: Exec, target: GradeTarget, grader: CommandGrader, run: RunRecord, patch: string, id: string, budget: Budget, docker?: string): Promise<Grade> {
	const config = target.spec.configs.find((entry) => entry.name === run.config) ?? { name: run.config };
	const samples = grader.samples ?? 1;
	// Every path the grader gets is random or named by the grade id, never by the run.
	const clone = mkdtempSync(join(tmpdir(), 'eval-grade-'));
	const gitDir = mkdtempSync(join(tmpdir(), 'eval-grade-git-'));
	const copies = mkdtempSync(join(tmpdir(), 'eval-grade-diff-'));
	// A grader in the agent image: one network, one proxy and one home per grade, named by the grade id.
	let network: Network | undefined;
	let home: string | undefined;
	let untrackProxy: (() => void) | undefined;
	let untrackCleanup: (() => void) | undefined;
	const dockerBin = docker ?? 'docker';
	try {
		const diff = join(copies, `${id}.patch`);
		copyFileSync(patch, diff);
		// Blind: the clone holds the base and the task setup only, never the harness files of the config. Every diff is then
		// judged against the same instruction files, and the clone does not reveal the config.
		await rebuildRun(exec, { task: target.spec.task, baseSha: target.baseSha, specDir: target.spec.dir, setup: setupFiles(grader.blind ? { name: 'base' } : config), patch: diff, dir: clone, gitDir, mirror: target.mirror, setupCommand: grader.container ? target.spec.task.container!.setup : undefined });
		if (grader.container) await refuseHardLinks(exec, clone);
		const env = { EVAL_GRADE_ID: id, EVAL_BASE: target.baseSha, EVAL_DIFF: diff, EVAL_SPEC_DIR: target.spec.dir, ...(grader.blind ? {} : { EVAL_CONFIG: run.config, EVAL_RUN_ID: run.id }) };
		let agent: Omit<AgentCall, 'name'> | undefined;
		if (grader.agentContainer) {
			if (!target.agentImage) throw new Error(`the grader ${grader.name} needs the agent image`);
			const own = { home: containerHome(grader.agentContainer), network: networkOf(`eval-grade-${id}`, allowedHosts(grader.agentContainer)) };
			({ home, network } = own);
			untrackProxy = trackContainer(network.proxy, dockerBin);
			// A signal ends grade.ts before this finally: the home holds a login, and the network stays without its removal.
			untrackCleanup = trackCleanup(() => {
				rmSync(own.home, { recursive: true, force: true });
				spawnSync(dockerBin, ['network', 'rm', own.network.network], { stdio: 'ignore', timeout: 10_000 });
			});
			await startNetwork(exec, network, target.agentImage, USER, dockerBin);
			agent = { agent: grader.agentContainer, image: target.agentImage, home, network, mounts: [target.spec.dir, GRADERS_DIR, diff], docker: dockerBin };
		}
		const results: SampleResult[] = [];
		for (let sample = 0; sample < samples; sample++) {
			if (sample > 0 && !fits(budget)) break;
			const result = await runSample(exec, grader, clone, { ...env, EVAL_SAMPLE: String(sample) }, grader.container ? { spec: target.spec.task.container!, imageId: target.imageId!, name: `eval-grade-${id}-${sample}`, mounts: [target.spec.dir, GRADERS_DIR, diff], docker } : undefined, agent ? { ...agent, name: `eval-grade-${id}-${sample}` } : undefined);
			// A grader that prints no cost costs nothing toward the budget.
			budget.spent += result.costUsd ?? 0;
			budget.costs.push(result.costUsd ?? 0);
			results.push(result);
		}
		const runDir = join(target.evalDir, 'runs', run.id);
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, `grade-${grader.name}.log`), samples === 1 ? results[0].log : results.map((result, sample) => `[sample ${sample}]\n${result.log}`).join('\n'));
		return mergeSamples(results, samples, grader.merge ?? 'majority', id);
	} catch (error) {
		return { status: 'error', id, findings: [], note: (error as Error).message.slice(0, 300) };
	} finally {
		// The exec of an aborted campaign starts nothing more: the cleanup does not use it.
		if (network) await stopNetwork(realExec, network, dockerBin);
		untrackProxy?.();
		untrackCleanup?.();
		if (home) await removeWorkspace(home);
		await removeWorkspace(clone);
		await removeWorkspace(gitDir);
		await removeWorkspace(copies);
	}
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function describe(grade: Grade) {
	if (grade.status !== 'ok') return `${grade.status}: ${grade.note ?? ''}`;
	const cost = grade.cached ? ', cached' : grade.costUsd === undefined ? '' : `, ${dollars(grade.costUsd)} $`;
	const samples = grade.samples ? `${grade.samples.filter((sample) => sample.status === 'ok').length}/${grade.samples.length} samples, ` : '';
	if (grade.unknown !== undefined) return `ok, ${samples}unknown: ${grade.unknown}${cost}`;
	return `ok, ${samples}${grade.samples ? `${grade.flagged ? 'flagged' : 'not flagged'}, ` : ''}${plural(grade.findings.length, 'finding')}${cost}`;
}

// Grades the runs in place, in a shuffled order, so a grader meets the configs interleaved. A progress line names the
// grade id and the grader, never the config: the summary at the end names the configs.
export async function gradeRuns(given: GradeTarget, { exec = realExec, graders: only, runs: onlyRuns, force = false, docker }: GradeOptions = {}): Promise<{ errors: number; spentUsd: number }> {
	const graders = (given.spec.graders ?? []).filter((grader) => !only || only.includes(grader.name));
	const image = await imageOf(exec, given, graders, docker);
	if ('problem' in image) throw new Error(image.problem);
	const target: GradeTarget = { ...given, imageId: image.imageId, agentImage: image.agentImage };
	const cacheDir = join(dirname(target.evalDir), 'cache', 'grades');
	const budget: Budget = { spent: 0, cap: target.spec.budget?.gradersUsd, costs: [] };
	// The clone of a command grader comes from the mirror of the repo. A grade without a mirror (grade.ts alone) makes it at the first clone.
	let mirror = target.mirror;
	let mirrorTried = false;
	const todo: { run: RunRecord; patch: string; diff: string }[] = [];
	for (const run of target.runs.filter((entry) => !onlyRuns || onlyRuns.includes(entry.id))) {
		const patch = patchOf(target.evalDir, run);
		const diff = patch ? readFileSync(patch, 'utf8') : '';
		const why = !GRADED.has(run.status) ? `run status ${run.status}` : !patch ? 'no diff.patch' : !diff.trim() ? 'empty diff' : undefined;
		if (why) for (const grader of graders) (run.grades ??= {})[grader.name] = { status: 'skipped', findings: [], note: why };
		else todo.push({ run, patch: patch!, diff });
	}
	const pairs = shuffle(todo, target.evalId).flatMap((item) => graders.map((grader) => ({ ...item, grader })));
	let errors = 0;
	for (const [position, { run, patch, diff, grader }] of pairs.entries()) {
		const id = randomBytes(4).toString('hex');
		let grade: Grade;
		if (grader.kind === 'pattern') {
			const findings = patternFindings(grader, diff);
			grade = { status: 'ok', id, findings, flagged: findings.length > 0 };
		} else {
			const config = target.spec.configs.find((entry) => entry.name === run.config);
			const file = join(cacheDir, `${gradeKey(target, grader, diff, config)}.json`);
			if (!force && existsSync(file)) {
				// A grade cached by an older version has no flagged.
				const cached = (JSON.parse(readFileSync(file, 'utf8')) as { grade: Grade }).grade;
				grade = { ...cached, ...(cached.unknown === undefined ? { flagged: cached.flagged ?? cached.findings.length > 0 } : {}), cached: true };
			} else if (!fits(budget)) grade = { status: 'budget', id, findings: [], note: 'the graders budget is spent' };
			else {
				if (!mirror && !mirrorTried && target.spec.task.mirror !== false) {
					mirrorTried = true;
					try {
						mirror = await prepareMirror(exec, { repo: target.spec.task.repo, baseSha: target.baseSha, cacheDir: join(dirname(target.evalDir), 'cache') });
					} catch (error) {
						console.error(`${(error as Error).message}. The graders clone from the repository itself.`);
					}
				}
				grade = await runCommand(exec, { ...target, mirror }, grader, run, patch, id, budget, docker);
				// A grade with a sample that the budget stopped stays out of the cache: the next pass runs all its samples.
				if (grade.status === 'ok' && !grade.samples?.some((sample) => sample.status === 'budget')) {
					mkdirSync(cacheDir, { recursive: true });
					writeFileSync(file, JSON.stringify({ evalId: target.evalId, grade }));
				}
			}
		}
		if (grade.status === 'error') errors += 1;
		(run.grades ??= {})[grader.name] = grade;
		console.log(`[${position + 1}/${pairs.length}] ${grade.id ?? id} ${grader.name} ${describe(grade)}`);
	}

	const configs = [...new Set(target.runs.map((run) => run.config))];
	const lines = configs.flatMap((config) => {
		const stats = gradeStats(target.runs.filter((run) => run.config === config && run.status !== 'skipped'));
		return graders.flatMap((grader) => {
			const own = stats?.[grader.name];
			if (!own) return [];
			const severities = Object.entries(own.bySeverity).map(([severity, count]) => `${severity} ${count}`).join(', ');
			return [`${config} ${grader.name}: ${own.withFindings}/${own.graded} runs with findings, ${plural(own.findings, 'finding')}${severities ? ` (${severities})` : ''}${own.unknown ? `, ${own.unknown} unknown` : ''}`];
		});
	});
	if (lines.length) console.log(`Findings per config:\n${lines.join('\n')}`);
	if (graders.some((grader) => grader.kind === 'command')) console.log(`Graders spent ${dollars(budget.spent)} $.`);
	return { errors, spentUsd: budget.spent };
}

type SavedEval = { id: string; baseSha: string; spec: GradeTarget['spec']; configs?: { name: string; grades?: unknown }[]; runs: RunRecord[] };

export async function main(argv: string[], exec: Exec = realExec): Promise<number> {
	let evalDir: string | undefined;
	let only: string[] | undefined;
	let onlyRuns: string[] | undefined;
	let specPath: string | undefined;
	let force = false;
	let docker: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (flag === '--graders') only = argv[++index]?.split(',');
		else if (flag === '--runs') onlyRuns = argv[++index]?.split(',');
		else if (flag === '--spec') specPath = argv[++index];
		else if (flag === '--force') force = true;
		else if (flag === '--docker') docker = argv[++index];
		else if (!flag.startsWith('-') && !evalDir) evalDir = resolve(flag);
		else {
			console.error(`${flag}: unknown option\n\n${USAGE}`);
			return 2;
		}
	}
	if (!evalDir || !existsSync(join(evalDir, 'eval.json'))) {
		console.error(`No eval.json in ${evalDir ?? 'the arguments'}.\n\n${USAGE}`);
		return 2;
	}
	const ev = JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8')) as SavedEval;
	let specDir = ev.spec.dir;
	let budget = ev.spec.budget;
	// The task of this pass. eval.json keeps its own.
	let gradedTask = ev.spec.task;
	if (specPath) {
		let spec: Spec;
		try {
			spec = loadSpec(resolve(specPath));
		} catch (error) {
			console.error(`${specPath}: ${(error as Error).message}`);
			return 2;
		}
		const task = ev.spec.task;
		if (spec.task.repo !== task.repo || spec.task.prompt !== task.prompt || spec.task.base !== task.base) {
			console.error(`${specPath} names another task than the eval: same repo, base and prompt are required.`);
			return 2;
		}
		// eval.json keeps the graders of the spec, by name, so it says what gave each grade.
		const added = spec.graders ?? [];
		ev.spec.graders = [...(ev.spec.graders ?? []).filter((grader) => !added.some((entry) => entry.name === grader.name)), ...added];
		specDir = spec.dir;
		const { container: _container, ...rest } = task;
		gradedTask = { ...rest, ...(spec.task.container ? { container: spec.task.container } : {}) };
		if (spec.budget.gradersUsd !== undefined) budget = { ...budget, gradersUsd: spec.budget.gradersUsd };
	}
	const names = (ev.spec.graders ?? []).map((grader) => grader.name);
	if (names.length === 0) {
		console.error(`The spec of ${evalDir} has no graders. Pass --spec with a spec that has some.\n\n${USAGE}`);
		return 2;
	}
	const unknown = (only ?? []).filter((name) => !names.includes(name));
	if (unknown.length) {
		console.error(`--graders: unknown grader ${unknown.join(', ')}. The spec has ${names.join(', ')}.`);
		return 2;
	}
	const target: GradeTarget = { evalId: ev.id, evalDir, baseSha: ev.baseSha, spec: { ...ev.spec, task: gradedTask, dir: specDir, budget }, runs: ev.runs };
	const image = await imageOf(exec, target, (target.spec.graders ?? []).filter((grader) => !only || only.includes(grader.name)), docker);
	if ('problem' in image) {
		console.error(image.problem);
		return 2;
	}
	const { errors } = await gradeRuns({ ...target, imageId: image.imageId, agentImage: image.agentImage }, { exec, graders: only, runs: onlyRuns, force, docker });
	// Another grade process may have saved its grades while this one ran: read eval.json again, and change only the
	// grades this process gave and the graders of its spec.
	const latest = JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8')) as SavedEval;
	const graded = only ?? names;
	const byId = new Map(ev.runs.map((run) => [run.id, run]));
	for (const run of latest.runs) {
		const mine = byId.get(run.id);
		if (!mine || (onlyRuns && !onlyRuns.includes(run.id))) continue;
		const grades = { ...run.grades };
		for (const name of graded) {
			if (mine.grades?.[name]) grades[name] = mine.grades[name];
			else delete grades[name];
		}
		if (Object.keys(grades).length) run.grades = grades;
		else delete run.grades;
	}
	latest.spec.graders = [...(latest.spec.graders ?? []).filter((grader) => !(ev.spec.graders ?? []).some((entry) => entry.name === grader.name)), ...(ev.spec.graders ?? [])];
	for (const config of latest.configs ?? []) {
		const stats = gradeStats(latest.runs.filter((run) => run.config === config.name && run.status !== 'skipped'));
		if (stats) config.grades = stats;
		else delete config.grades;
	}
	// A new file, then a rename: a reader never sees half an eval.json.
	const temporary = join(evalDir, `eval.json.${process.pid}.tmp`);
	writeFileSync(temporary, JSON.stringify(latest));
	renameSync(temporary, join(evalDir, 'eval.json'));
	return errors ? 1 : 0;
}

if (import.meta.main) {
	stopOnSignal();
	// The token of a Claude grader leaves the environment before any child process starts.
	claudeToken();
	process.exitCode = await main(process.argv.slice(2));
}
