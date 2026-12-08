// Loads and validates an eval spec. Every error names the field and carries exit code 2.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

import { loadConfig } from '../context-tracer/tracer.ts';
import type { CommandPatterns } from '../context-tracer/tracer.ts';
import { parseExpectations } from '../session-explorer/expect.ts';
import type { RawExpectation } from '../session-explorer/expect.ts';
import { expandVars, specVars } from './vars.ts';

export class SpecError extends Error {
	exitCode = 2;
}

export const PERMISSION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const AGENT_NAMES = ['claude', 'codex', 'opencode', 'grok'] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
// These fields drive the Claude Code CLI. The other agents have no such option.
const CLAUDE_ONLY = ['userClaudeMd', 'appendSystemPrompt', 'settings', 'skills', 'plugins', 'permissionMode', 'allowedTools', 'disallowedTools', 'mcpConfig', 'bare'] as const;
export const EFFORTS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh'], grok: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } as const;
export type Effort = (typeof EFFORTS.claude)[number];

export type Config = {
	name: string;
	// One sentence for a reader of the results. Not part of the cache key.
	description?: string;
	// Unset means claude. The runner leaves it unset, so the cache keys of the Claude configs stay the same.
	agent?: AgentName;
	// Dollars for one million tokens, for an agent that prints tokens but no cost (codex). cacheRead is a multiple of input.
	price?: { input: number; output: number; cacheRead?: number };
	// Run the agent in a Docker container (Claude Code, codex and opencode). See container.ts.
	container?: boolean;
	// Names of host environment variables passed into the container, for a login the auth file does not hold.
	containerEnv?: string[];
	// Hosts the container may reach besides the defaults of its agent (container/allow.json): a name, or *.domain.
	containerAllow?: string[];
	// Trajectory expectations of this config (session-explorer/expect.ts), as written. Not part of the cache key.
	expectations?: RawExpectation[];
	model?: string;
	// The reasoning effort. Unset: the default of the agent (Claude Code in print mode sends medium). opencode has no
	// flag: it names a variant in the model, provider/model#variant.
	effort?: Effort;
	claudeMd?: { text: string } | { file: string };
	// Plays the user CLAUDE.md (~/.claude/CLAUDE.md): Claude Code reads it in addition to the CLAUDE.md of the project.
	// The runs read no user memory, so the runner writes it as CLAUDE.local.md in the clone.
	userClaudeMd?: { text: string } | { file: string };
	appendSystemPrompt?: string;
	settings?: Record<string, unknown> | string;
	skills?: string[];
	// Paths of the task repository that the runner deletes from the clone before the setup commit, such as the
	// committed harness of the team (AGENTS.md, .claude). A config without them measures the repository bare.
	remove?: string[];
	// Files the runner writes into the clone before the setup commit, by relative path: a variant of a committed
	// AGENTS.md, for example. The file keeps its path, so it never masks the instruction files of other directories.
	files?: Record<string, { text: string } | { file: string }>;
	// Pattern edits of the files of the clone, in order, after `remove` and `files` (edits.ts). One config serves every
	// base commit: the edit applies to the text of each base.
	edits?: Edit[];
	plugins?: string[];
	permissionMode?: PermissionMode;
	allowedTools?: string[];
	disallowedTools?: string[];
	mcpConfig?: Record<string, unknown> | string;
	bare?: boolean;
	sandbox?: boolean;
};
// One edit of a file of the clone. A heading is the text of a Markdown heading, the full heading line, or /regex/flags
// tested on the heading line.
export type Edit =
	| { file: string; replace: string; with: string; flags?: string; count?: number }
	| { file: string; moveSection: string; after?: string; before?: string; pointer?: string }
	| { file: string; removeSection: string; pointer?: string }
	| { file: string; append: string; create?: boolean }
	| { file: string; prepend: string; create?: boolean };
export const EDIT_KINDS = ['replace', 'moveSection', 'removeSection', 'append', 'prepend'] as const;

export type Spec = {
	name: string;
	dir: string;
	// category: the kind of task, for the routing table (matrix.ts). Not part of the cache key.
	// summary: one sentence for a reader of the results. Not part of the cache key.
	task: { repo: string; base: string; category?: string; summary?: string; prompt?: string; promptFile?: string; timeoutSec: number; setup?: { command: string; timeoutSec: number }; acceptance: { command: string; timeoutSec: number; infraExitCode?: number; passEnv?: string[]; failedPattern?: string }; container?: CheckContainer; hiddenTests?: { commit: string; paths: string[] }; services?: Service[]; mirror?: false };
	// gradersUsd: the budget of the command graders, apart from the budget of the agents.
	budget: { perRunUsd: number; perEvalUsd: number; gradersUsd?: number };
	runs: number;
	configs: Config[];
	graders?: Grader[];
	// Regexes that add to the default command classes of the behavior metrics, and to the verify commands.
	commands?: CommandPatterns;
	// Trajectory expectations of every config. `fileExpectations`: the ones of the config file, copied by loadSpec so that
	// eval.json keeps the rules that the runs used.
	expectations?: RawExpectation[];
	fileExpectations?: RawExpectation[];
};

// A grader judges the diff of a run after the eval (grade.ts). A command grader is a process that prints its findings
// as JSON. Blind, it never sees the config name or the run id. A pattern grader reads the added lines of diff.patch.
// `samples`: how many times the command runs per diff, default 1. `merge`: how the samples give one verdict, default majority.
// Both are absent when the spec does not set them, so an older eval.json has the same graders.
export type CommandGrader = { name: string; description?: string; kind: 'command'; command: string; timeoutSec: number; blind: boolean; samples?: number; merge?: GraderMerge; passEnv?: string[]; container?: true; agentContainer?: GraderAgent };
// The agent image of a grader with `agentContainer`: a model review (graders/review.mjs, graders/review-codex.mjs) behind the
// proxy of that agent, with the clone read-only.
export type GraderAgent = 'claude' | 'codex';
export type GraderMerge = 'majority' | 'union';
export type PatternRule = { name: string; pattern: string; paths?: string; severity: string };
export type RequiredPath = { name: string; paths: string; severity: string };
export type PatternGrader = { name: string; description?: string; kind: 'pattern'; rules: PatternRule[]; require: RequiredPath[] };
export type Grader = CommandGrader | PatternGrader;

// A container that runs while the agent works, for example the database of the tests. `agentEnv` is the environment the
// agent gets: `${host}` and `${port}` name the service, as the agent reaches it. The acceptance check does not use it.
// The container has no capability but those of `capAdd`, and a read-only root: `tmpfs` lists where it writes.
export type Service = { name: string; image: string; port: number; env?: Record<string, string>; tmpfs?: string[]; capAdd?: string[]; ready: string[]; agentEnv: Record<string, string> };

type Obj = Record<string, unknown>;
const fail = (field: string, problem: string): never => {
	throw new SpecError(`${field}: ${problem}`);
};
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function object(value: unknown, field: string, known: string[]): Obj {
	if (!isObject(value)) return fail(field, 'required object');
	for (const key of Object.keys(value)) if (!known.includes(key)) fail(`${field}.${key}`, 'unknown field');
	return value;
}
function string(value: unknown, field: string): string {
	return typeof value === 'string' && value !== '' ? value : fail(field, 'required string');
}
// A description is a non-empty string, kept only when set, so a spec without one gives the same object as before.
function descriptionOf(value: unknown, field: string): { description?: string } {
	return value === undefined || value === null ? {} : { description: string(value, field) };
}
function optional<T>(value: unknown, field: string, read: (value: unknown, field: string) => T): T | undefined {
	return value === undefined || value === null ? undefined : read(value, field);
}
function number(value: unknown, field: string, min: number, max = Infinity, integer = false): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
		return fail(field, `required ${integer ? 'integer' : 'number'}${max === Infinity ? ` above ${min}` : ` from ${min} to ${max}`}`);
	}
	return value;
}
function strings(value: unknown, field: string): string[] {
	if (!Array.isArray(value)) return fail(field, 'required array of strings');
	return value.map((item, index) => string(item, `${field}[${index}]`));
}

// A command that prepares the clone before the agent starts, for example `pnpm install --frozen-lockfile`.
function setupOf(value: unknown, at = 'spec.task.setup') {
	const setup = object(value, at, ['command', 'timeoutSec']);
	return { command: string(setup.command, `${at}.command`), timeoutSec: optional(setup.timeoutSec, `${at}.timeoutSec`, (entry, field) => number(entry, field, 1)) ?? 600 };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The runner sets these for the agent: a service must not replace them.
const RESERVED_ENV = new Set(['PATH', 'HOME', 'PWD', 'USER', 'TMPDIR', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy']);

function envOf(value: unknown, field: string, reserved: boolean): Record<string, string> {
	const entries = Object.entries(object(value, field, Object.keys(isObject(value) ? value : {})));
	for (const [key, entry] of entries) {
		if (!ENV_NAME.test(key)) fail(`${field}.${key}`, 'must be a variable name');
		if (reserved && RESERVED_ENV.has(key)) fail(`${field}.${key}`, 'the runner sets this variable');
		if (typeof entry !== 'string') fail(`${field}.${key}`, 'required string');
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

function servicesOf(value: unknown): Service[] {
	if (!Array.isArray(value) || value.length === 0) return fail('spec.task.services', 'required non-empty array');
	const names = new Set<string>();
	return value.map((raw, index) => {
		const field = `spec.task.services[${index}]`;
		const service = object(raw, field, ['name', 'image', 'port', 'env', 'tmpfs', 'capAdd', 'ready', 'agentEnv']);
		const name = string(service.name, `${field}.name`);
		// The name is the network alias of the service in a container run: one DNS label.
		if (!/^[a-z][a-z0-9-]{0,30}$/.test(name)) fail(`${field}.name`, 'must match [a-z][a-z0-9-]{0,30}');
		if (name === 'eval-proxy' || names.has(name)) fail(`${field}.name`, `${name} is taken`);
		names.add(name);
		const ready = strings(service.ready, `${field}.ready`);
		if (ready.length === 0) fail(`${field}.ready`, 'required non-empty array: the command that succeeds once the service answers');
		const agentEnv = envOf(service.agentEnv, `${field}.agentEnv`, true);
		if (Object.keys(agentEnv).length === 0) fail(`${field}.agentEnv`, 'required non-empty object');
		const tmpfs = optional(service.tmpfs, `${field}.tmpfs`, strings);
		for (const path of tmpfs ?? []) if (!path.startsWith('/')) fail(`${field}.tmpfs`, `${path} must be an absolute path`);
		const env = optional(service.env, `${field}.env`, (entry, at) => envOf(entry, at, false));
		const capAdd = optional(service.capAdd, `${field}.capAdd`, strings);
		for (const cap of capAdd ?? []) if (!/^[A-Z_]+$/.test(cap) || cap === 'ALL' || cap === 'SYS_ADMIN' || cap === 'NET_ADMIN') fail(`${field}.capAdd`, `${cap}: name one capability, not ALL, SYS_ADMIN or NET_ADMIN`);
		return { name, image: string(service.image, `${field}.image`), port: number(service.port, `${field}.port`, 1, 65535, true), ...(env ? { env } : {}), ...(tmpfs ? { tmpfs } : {}), ...(capAdd ? { capAdd } : {}), ready, agentEnv };
	});
}

// The exit code by which the acceptance command says that it failed before it judged the agent. 0 and 1 are taken.
function infraExitCodeOf(value: unknown): { infraExitCode?: number } {
	if (value === undefined || value === null) return {};
	if (!Number.isInteger(value) || (value as number) < 2 || (value as number) > 255) fail('spec.task.acceptance.infraExitCode', 'an integer from 2 to 255');
	return { infraExitCode: value as number };
}

// Names of host variables that the command gets besides HOST_ENV (exec.ts). Kept only when set: an older spec keeps its keys.
function passEnvOf(value: unknown, field: string): { passEnv?: string[] } {
	const names = optional(value, field, strings);
	for (const name of names ?? []) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(field, `${name} is not a variable name`);
	return names ? { passEnv: names } : {};
}

// The container of the acceptance command and of the graders with `container: true` (check-container.ts). `setup`
// replaces task.setup for their clone: it can install the binaries of Linux.
export type CheckContainer = { image: string; memory: string; cpus: number; env: Record<string, string>; setup?: { command: string; timeoutSec: number } };

function checkContainerOf(value: unknown, dir: string): CheckContainer {
	const at = 'spec.task.container';
	const container = object(value, at, ['image', 'memory', 'cpus', 'env', 'setup']);
	const image = string(container.image, `${at}.image`);
	if (!/^[A-Za-z0-9]/.test(image)) fail(`${at}.image`, `${image} is not an image name`);
	const memory = optional(container.memory, `${at}.memory`, string) ?? '4g';
	if (!/^[1-9][0-9]*[mg]$/.test(memory)) fail(`${at}.memory`, 'a number of megabytes or gigabytes, such as 512m or 4g');
	const cpus = optional(container.cpus, `${at}.cpus`, (entry, field) => number(entry, field, 0.01)) ?? 2;
	const env: Record<string, string> = {};
	for (const [name, text] of Object.entries(isObject(container.env ?? {}) ? ((container.env ?? {}) as Record<string, unknown>) : fail(`${at}.env`, 'required object'))) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${at}.env`, `${name} is not a variable name`);
		// The client reads each value from its own environment: these names would change the client or the runner.
		if (/^(PATH|HOME|EVAL_.*|DOCKER_.*)$/.test(name)) fail(`${at}.env`, `${name} belongs to the runner`);
		env[name] = typeof text === 'string' ? text : fail(`${at}.env.${name}`, 'required string');
	}
	// The container mounts the spec folder. The folders are compared by identity: two spellings, or a link, can be one folder.
	const folder = statSync(dir, { throwIfNoEntry: false });
	for (const [name, start] of [['home folder', homedir()], ['temporary folder', tmpdir()]]) {
		for (let path = realpathSync(start); folder; path = dirname(path)) {
			const parent = statSync(path);
			if (parent.dev === folder.dev && parent.ino === folder.ino) fail(at, `the spec folder holds the ${name}, and the container mounts it: move the spec to a folder of its own`);
			if (path === dirname(path)) break;
		}
	}
	const setup = optional(container.setup, `${at}.setup`, (entry, field) => setupOf(entry, field));
	return { image, memory, cpus, env, ...(setup ? { setup } : {}) };
}

const SLUG = /^[a-z0-9-]+$/;

function regex(value: unknown, field: string): string {
	const source = string(value, field);
	try {
		new RegExp(source);
	} catch {
		fail(field, `${source} is not a valid regular expression`);
	}
	return source;
}

// The regex that finds the names of the failing tests in the output of the check. Kept only when set: an older spec keeps its keys.
function failedPatternOf(value: unknown): { failedPattern?: string } {
	const failedPattern = optional(value, 'spec.task.acceptance.failedPattern', regex);
	if (failedPattern === undefined) return {};
	// The alternative with nothing always matches, so the match tells the number of groups.
	if (new RegExp(`${failedPattern}|`).exec('')!.length < 2) fail('spec.task.acceptance.failedPattern', 'needs a group: it is the name of the test');
	return { failedPattern };
}

// Names unique in their list, each a slug.
function slugOf(value: unknown, field: string, seen: Set<string>): string {
	const name = string(value, field);
	if (!SLUG.test(name)) fail(field, 'must match [a-z0-9-]+');
	if (seen.has(name)) fail(field, `duplicate name "${name}"`);
	seen.add(name);
	return name;
}

function gradersOf(value: unknown, hasContainer: boolean): Grader[] {
	if (!Array.isArray(value) || value.length === 0) return fail('spec.graders', 'required non-empty array');
	const names = new Set<string>();
	return value.map((raw, index): Grader => {
		const at = `spec.graders[${index}]`;
		const kind = isObject(raw) ? raw.kind : undefined;
		if (kind !== 'command' && kind !== 'pattern') return fail(`${at}.kind`, 'must be one of command, pattern');
		if (kind === 'command') {
			const grader = object(raw, at, ['name', 'description', 'kind', 'command', 'timeoutSec', 'blind', 'samples', 'merge', 'passEnv', 'container', 'agentContainer']);
			const name = slugOf(grader.name, `${at}.name`, names);
			if (grader.blind !== undefined && grader.blind !== null && typeof grader.blind !== 'boolean') fail(`${at}.blind`, 'required boolean');
			const timeoutSec = optional(grader.timeoutSec, `${at}.timeoutSec`, (entry, field) => number(entry, field, 1)) ?? 1800;
			const samples = optional(grader.samples, `${at}.samples`, (entry, field) => number(entry, field, 1, 5, true));
			const merge = optional(grader.merge, `${at}.merge`, (entry, field) => (entry === 'majority' || entry === 'union' ? entry : fail(field, 'must be one of majority, union')));
			if (grader.container !== undefined && grader.container !== null && typeof grader.container !== 'boolean') fail(`${at}.container`, 'required boolean');
			if (grader.container && !hasContainer) fail(`${at}.container`, 'needs spec.task.container');
			if (grader.container && grader.passEnv) fail(`${at}.passEnv`, 'no host variable enters a container: use spec.task.container.env');
			const agentContainer = optional(grader.agentContainer, `${at}.agentContainer`, (entry, field) => (entry === 'claude' || entry === 'codex' ? entry : fail(field, 'must be one of claude, codex')));
			if (agentContainer && grader.container) fail(`${at}.agentContainer`, 'a grader runs in one container: remove container or agentContainer');
			if (agentContainer && grader.passEnv) fail(`${at}.passEnv`, 'no host variable enters a container: the runner gives the login of the agent');
			return { name, ...descriptionOf(grader.description, `${at}.description`), kind, command: string(grader.command, `${at}.command`), timeoutSec, blind: grader.blind !== false, ...(samples === undefined ? {} : { samples }), ...(merge === undefined ? {} : { merge }), ...passEnvOf(grader.passEnv, `${at}.passEnv`), ...(grader.container ? { container: true as const } : {}), ...(agentContainer ? { agentContainer } : {}) };
		}
		const grader = object(raw, at, ['name', 'description', 'kind', 'rules', 'require']);
		const name = slugOf(grader.name, `${at}.name`, names);
		const list = (entry: unknown, field: string) => (Array.isArray(entry) ? entry : fail(field, 'required array'));
		const ruleNames = new Set<string>();
		const rules = (optional(grader.rules, `${at}.rules`, list) ?? []).map((entry, position) => {
			const field = `${at}.rules[${position}]`;
			const rule = object(entry, field, ['name', 'pattern', 'paths', 'severity']);
			const paths = optional(rule.paths, `${field}.paths`, regex);
			return { name: slugOf(rule.name, `${field}.name`, ruleNames), pattern: regex(rule.pattern, `${field}.pattern`), ...(paths === undefined ? {} : { paths }), severity: string(rule.severity, `${field}.severity`) };
		});
		const required = (optional(grader.require, `${at}.require`, list) ?? []).map((entry, position) => {
			const field = `${at}.require[${position}]`;
			const rule = object(entry, field, ['name', 'paths', 'severity']);
			return { name: slugOf(rule.name, `${field}.name`, ruleNames), paths: regex(rule.paths, `${field}.paths`), severity: string(rule.severity, `${field}.severity`) };
		});
		if (rules.length === 0 && required.length === 0) fail(at, 'a pattern grader needs at least one entry in rules or require');
		return { name, ...descriptionOf(grader.description, `${at}.description`), kind, rules, require: required };
	});
}

// A heading written /source/flags is a regular expression. Any other heading is a text. Throws on a bad expression.
export function headingRegex(heading: string): RegExp | undefined {
	const match = /^\/(.+)\/([a-z]*)$/s.exec(heading);
	if (!match) return undefined;
	if (!/^[imsu]*$/.test(match[2])) throw new SyntaxError(`flags ${match[2]}`);
	return new RegExp(match[1], match[2]);
}

const EDIT_FIELDS: Record<(typeof EDIT_KINDS)[number], string[]> = {
	replace: ['file', 'replace', 'with', 'flags', 'count'],
	moveSection: ['file', 'moveSection', 'after', 'before', 'pointer'],
	removeSection: ['file', 'removeSection', 'pointer'],
	append: ['file', 'append', 'create'],
	prepend: ['file', 'prepend', 'create']
};

function editsOf(value: unknown, at: string, insideClone: (path: string, field: string) => void): Edit[] {
	if (!Array.isArray(value) || value.length === 0) return fail(at, 'required non-empty array');
	return value.map((raw, index): Edit => {
		const field = `${at}[${index}]`;
		if (!isObject(raw)) return fail(field, 'required object');
		const kinds = EDIT_KINDS.filter((kind) => raw[kind] !== undefined && raw[kind] !== null);
		if (kinds.length !== 1) return fail(field, `set exactly one of ${EDIT_KINDS.join(', ')}`);
		const kind = kinds[0];
		const edit = object(raw, field, EDIT_FIELDS[kind]);
		const file = string(edit.file, `${field}.file`);
		insideClone(file, `${field}.file`);
		const heading = (entry: unknown, name: string) => {
			const text = string(entry, name);
			try {
				headingRegex(text);
			} catch {
				fail(name, `${text} is not a valid regular expression`);
			}
			return text;
		};
		const pointer = optional(edit.pointer, `${field}.pointer`, string);
		const withPointer = pointer === undefined ? {} : { pointer };
		if (kind === 'replace') {
			const flags = optional(edit.flags, `${field}.flags`, string);
			if (flags !== undefined && (!/^[msi]+$/.test(flags) || new Set(flags).size !== flags.length)) fail(`${field}.flags`, 'a combination of m, s and i');
			const pattern = string(edit.replace, `${field}.replace`);
			try {
				new RegExp(pattern, flags);
			} catch {
				fail(`${field}.replace`, `${pattern} is not a valid regular expression`);
			}
			// An empty `with` deletes the match.
			if (typeof edit.with !== 'string') fail(`${field}.with`, 'required string');
			const count = optional(edit.count, `${field}.count`, (entry, name) => number(entry, name, 1, 1000, true));
			return { file, replace: pattern, with: edit.with as string, ...(flags === undefined ? {} : { flags }), ...(count === undefined ? {} : { count }) };
		}
		if (kind === 'moveSection') {
			const after = optional(edit.after, `${field}.after`, heading);
			const before = optional(edit.before, `${field}.before`, heading);
			if ((after === undefined) === (before === undefined)) fail(field, 'set exactly one of after and before');
			return { file, moveSection: heading(edit.moveSection, `${field}.moveSection`), ...(after === undefined ? { before } : { after }), ...withPointer };
		}
		if (kind === 'removeSection') return { file, removeSection: heading(edit.removeSection, `${field}.removeSection`), ...withPointer };
		const text = string(edit[kind], `${field}.${kind}`);
		if (edit.create !== undefined && edit.create !== null && typeof edit.create !== 'boolean') fail(`${field}.create`, 'required boolean');
		const create = edit.create === true ? { create: true } : {};
		return kind === 'append' ? { file, append: text, ...create } : { file, prepend: text, ...create };
	});
}

function commandsOf(value: unknown): CommandPatterns {
	const commands = object(value, 'spec.commands', ['test', 'types', 'lint', 'build']);
	const result: CommandPatterns = {};
	for (const name of ['test', 'types', 'lint', 'build'] as const) {
		const patterns = optional(commands[name], `spec.commands.${name}`, strings);
		if (patterns) result[name] = patterns.map((pattern, index) => regex(pattern, `spec.commands.${name}[${index}]`));
	}
	return result;
}

// The expectations of a spec or of one of its configs. `projects` belongs to the config file: a spec has one project.
// The rules stay as written: a spec saved in eval.json or written again by eval diff validates again.
function expectationsOf(value: unknown, at: string): RawExpectation[] {
	try {
		parseExpectations(value, at);
	} catch (error) {
		throw new SpecError((error as Error).message);
	}
	const entries = value as RawExpectation[];
	entries.forEach((entry, index) => {
		if ('projects' in entry) fail(`${at}[${index}].projects`, 'only the config file filters rules by project');
	});
	return entries;
}

export function validateSpec(raw: unknown, dir: string): Spec {
	const spec = object(raw, 'spec', ['name', 'task', 'budget', 'runs', 'configs', 'graders', 'commands', 'expectations']);
	const name = string(spec.name, 'spec.name');
	if (!/^[a-z0-9-]+$/.test(name)) fail('spec.name', 'must match [a-z0-9-]+');

	const task = object(spec.task, 'spec.task', ['repo', 'base', 'category', 'summary', 'prompt', 'promptFile', 'timeoutSec', 'setup', 'acceptance', 'hiddenTests', 'services', 'mirror', 'container']);
	const prompt = optional(task.prompt, 'spec.task.prompt', string);
	const promptFile = optional(task.promptFile, 'spec.task.promptFile', string);
	if ((prompt === undefined) === (promptFile === undefined)) fail('spec.task.prompt', 'set exactly one of prompt and promptFile');
	const mirror = task.mirror ?? true;
	if (typeof mirror !== 'boolean') fail('spec.task.mirror', 'true or false');
	const acceptance = object(task.acceptance, 'spec.task.acceptance', ['command', 'timeoutSec', 'infraExitCode', 'passEnv', 'failedPattern']);
	const container = optional(task.container, 'spec.task.container', (value) => checkContainerOf(value, dir));
	if (container && acceptance.passEnv) fail('spec.task.acceptance.passEnv', 'no host variable enters a container: use spec.task.container.env');
	let hiddenTests: { commit: string; paths: string[] } | undefined;
	if (task.hiddenTests !== undefined && task.hiddenTests !== null) {
		const hidden = object(task.hiddenTests, 'spec.task.hiddenTests', ['commit', 'paths']);
		const paths = strings(hidden.paths, 'spec.task.hiddenTests.paths');
		if (paths.length === 0) fail('spec.task.hiddenTests.paths', 'required non-empty array');
		// A hidden test is written into the clone: it must stay inside it, and out of the git dir.
		for (const path of paths) {
			const parts = path.split('/');
			if (path.startsWith('/') || parts.includes('..') || parts.includes('') || parts[0] === '.git') fail('spec.task.hiddenTests.paths', `${path} must be a relative path inside the clone, outside .git`);
		}
		hiddenTests = { commit: string(hidden.commit, 'spec.task.hiddenTests.commit'), paths };
	}

	const budget = object(spec.budget, 'spec.budget', ['perRunUsd', 'perEvalUsd', 'gradersUsd']);
	const gradersUsd = optional(budget.gradersUsd, 'spec.budget.gradersUsd', (value, field) => number(value, field, 0.000001));
	const graders = optional(spec.graders, 'spec.graders', (value) => gradersOf(value, container !== undefined));
	const runs = optional(spec.runs, 'spec.runs', (value, field) => number(value, field, 1, 20, true)) ?? 3;

	if (!Array.isArray(spec.configs) || spec.configs.length < 1 || spec.configs.length > 8) fail('spec.configs', 'required array of 1 to 8 configs');
	const seen = new Set<string>();
	const configs = (spec.configs as unknown[]).map((entry, index) => {
		const at = `spec.configs[${index}]`;
		const config = object(entry, at, ['name', 'description', 'model', 'effort', 'claudeMd', 'userClaudeMd', 'appendSystemPrompt', 'settings', 'skills', 'remove', 'files', 'edits', 'plugins', 'permissionMode', 'allowedTools', 'disallowedTools', 'mcpConfig', 'bare', 'sandbox', 'agent', 'price', 'container', 'containerEnv', 'containerAllow', 'expectations']);
		const configName = string(config.name, `${at}.name`);
		if (!/^[a-z0-9-]+$/.test(configName)) fail(`${at}.name`, 'must match [a-z0-9-]+');
		if (seen.has(configName)) fail(`${at}.name`, `duplicate config name "${configName}"`);
		seen.add(configName);
		const result: Config = { name: configName, ...descriptionOf(config.description, `${at}.description`) };
		const model = optional(config.model, `${at}.model`, string);
		if (model !== undefined) result.model = model;
		for (const key of ['claudeMd', 'userClaudeMd'] as const) {
			if (config[key] === undefined || config[key] === null) continue;
			const md = object(config[key], `${at}.${key}`, ['text', 'file']);
			if ((md.text === undefined) === (md.file === undefined)) fail(`${at}.${key}`, 'set exactly one of text and file');
			result[key] = md.text !== undefined ? { text: string(md.text, `${at}.${key}.text`) } : { file: resolve(dir, string(md.file, `${at}.${key}.file`)) };
		}
		const append = optional(config.appendSystemPrompt, `${at}.appendSystemPrompt`, string);
		if (append !== undefined) result.appendSystemPrompt = append;
		for (const key of ['settings', 'mcpConfig'] as const) {
			const value = config[key];
			if (value === undefined || value === null) continue;
			result[key] = typeof value === 'string' ? resolve(dir, string(value, `${at}.${key}`)) : isObject(value) ? value : fail(`${at}.${key}`, 'required object or file path');
		}
		for (const key of ['skills', 'plugins'] as const) {
			const value = optional(config[key], `${at}.${key}`, strings);
			if (value) result[key] = value.map((path) => resolve(dir, path));
		}
		const insideClone = (path: string, field: string) => {
			const parts = path.split('/');
			if (path.startsWith('/') || parts.includes('..') || parts.includes('') || parts.includes('.') || parts[0] === '.git') fail(field, `${path} must be a relative path inside the clone, outside .git`);
		};
		const remove = optional(config.remove, `${at}.remove`, strings);
		if (remove) {
			for (const path of remove) insideClone(path, `${at}.remove`);
			result.remove = remove;
		}
		if (config.files !== undefined && config.files !== null) {
			if (!isObject(config.files)) fail(`${at}.files`, 'required object of path to { text } or { file }');
			result.files = {};
			for (const [path, value] of Object.entries(config.files as Record<string, unknown>)) {
				insideClone(path, `${at}.files`);
				const entry = object(value, `${at}.files.${path}`, ['text', 'file']);
				if ((entry.text === undefined) === (entry.file === undefined)) fail(`${at}.files.${path}`, 'set exactly one of text and file');
				result.files[path] = entry.text !== undefined ? { text: string(entry.text, `${at}.files.${path}.text`) } : { file: resolve(dir, string(entry.file, `${at}.files.${path}.file`)) };
			}
		}
		const edits = optional(config.edits, `${at}.edits`, (value, field) => editsOf(value, field, insideClone));
		if (edits) result.edits = edits;
		for (const key of ['allowedTools', 'disallowedTools'] as const) {
			const value = optional(config[key], `${at}.${key}`, strings);
			if (value) result[key] = value;
		}
		if (config.permissionMode !== undefined && config.permissionMode !== null) {
			if (!(PERMISSION_MODES as readonly unknown[]).includes(config.permissionMode)) fail(`${at}.permissionMode`, `must be one of ${PERMISSION_MODES.join(', ')}`);
			result.permissionMode = config.permissionMode as PermissionMode;
		}
		if (config.bare !== undefined && config.bare !== null) {
			if (typeof config.bare !== 'boolean') fail(`${at}.bare`, 'required boolean');
			result.bare = config.bare as boolean;
		}
		if (config.sandbox !== undefined && config.sandbox !== null) {
			if (typeof config.sandbox !== 'boolean') fail(`${at}.sandbox`, 'required boolean');
			result.sandbox = config.sandbox as boolean;
		}
		if (config.agent !== undefined && config.agent !== null) {
			if (!(AGENT_NAMES as readonly unknown[]).includes(config.agent)) fail(`${at}.agent`, `must be one of ${AGENT_NAMES.join(', ')}`);
			if (config.agent !== 'claude') result.agent = config.agent as AgentName;
		}
		if (config.price !== undefined && config.price !== null) {
			const price = object(config.price, `${at}.price`, ['input', 'output', 'cacheRead']);
			result.price = { input: number(price.input, `${at}.price.input`, 0), output: number(price.output, `${at}.price.output`, 0) };
			const cacheRead = optional(price.cacheRead, `${at}.price.cacheRead`, (value, field) => number(value, field, 0, 1));
			if (cacheRead !== undefined) result.price.cacheRead = cacheRead;
		}
		if (config.container !== undefined && config.container !== null) {
			if (typeof config.container !== 'boolean') fail(`${at}.container`, 'required boolean');
			if (config.container) result.container = true;
		}
		const containerEnv = optional(config.containerEnv, `${at}.containerEnv`, strings);
		if (containerEnv) {
			if (!result.container) fail(`${at}.containerEnv`, 'only for a config with container: true');
			for (const name of containerEnv) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${at}.containerEnv`, `${name} is not a variable name`);
			result.containerEnv = containerEnv;
		}
		const containerAllow = optional(config.containerAllow, `${at}.containerAllow`, strings);
		if (containerAllow) {
			if (!result.container) fail(`${at}.containerAllow`, 'only for a config with container: true');
			for (const host of containerAllow) if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) fail(`${at}.containerAllow`, `${host} is not a host name or *.domain`);
			result.containerAllow = containerAllow;
		}
		if (config.effort !== undefined && config.effort !== null) {
			const agent = result.agent ?? 'claude';
			if (agent === 'opencode') fail(`${at}.effort`, 'opencode has no effort flag: name a variant in the model, provider/model#variant');
			const levels: readonly string[] = EFFORTS[agent];
			if (!levels.includes(config.effort as string)) fail(`${at}.effort`, `must be one of ${levels.join(', ')} for ${agent}`);
			result.effort = config.effort as Effort;
		}
		// Claude Code in a container: the container is the boundary. Its Linux sandbox needs bubblewrap, which a container
		// with no privilege does not give. A plugin folder is on this machine, out of the container.
		if (result.container && !result.agent) {
			if (result.sandbox) fail(`${at}.sandbox`, 'a Claude config in a container has no sandbox: the container is the boundary');
			if (result.plugins?.length) fail(`${at}.plugins`, 'a plugin folder is on this machine, and the container does not see it');
		}
		if (result.price && result.agent !== 'codex') fail(`${at}.price`, 'only codex needs a price: the other agents give their cost');
		if (result.agent) {
			for (const key of CLAUDE_ONLY) if (result[key] !== undefined) fail(`${at}.${key}`, `a Claude Code option: agent ${result.agent} has none`);
			// Codex always runs its shell in its workspace-write sandbox. opencode has no sandbox: the spec must say it knows.
			if (result.agent === 'codex' && result.sandbox === false) fail(`${at}.sandbox`, 'codex always runs in its workspace-write sandbox');
			// Grok runs in its `workspace` sandbox profile, on this machine only: the image holds no Grok.
			if (result.agent === 'grok' && result.sandbox === false) fail(`${at}.sandbox`, 'grok always runs in its workspace sandbox profile');
			if (result.agent === 'grok' && result.container) fail(`${at}.container`, 'grok does not run in a container: the image holds no Grok');
			if (result.agent === 'opencode' && !result.container && result.sandbox !== false) fail(`${at}.sandbox`, 'opencode has no sandbox: its shell runs on this machine, outside the clone. Set container: true, or sandbox: false to accept that');
			// Without a model, opencode takes the last model of the user (~/.local/state/opencode/model.json).
			if (result.agent === 'opencode' && !result.model) fail(`${at}.model`, 'opencode needs a model, as provider/model');
		}
		if (config.expectations !== undefined) result.expectations = expectationsOf(config.expectations, `${at}.expectations`);
		// The runner writes these files after the edits, so an edit of one of them would be lost.
		const later = [...(result.claudeMd ? [result.agent ? 'AGENTS.md' : 'CLAUDE.md'] : []), ...(result.userClaudeMd ? ['CLAUDE.local.md'] : [])];
		const skillDirs = (result.skills ?? []).map((skill) => `.claude/skills/${basename(skill)}`);
		for (const [index, edit] of (result.edits ?? []).entries()) {
			if (later.includes(edit.file) || skillDirs.some((target) => edit.file === target || edit.file.startsWith(`${target}/`))) fail(`${at}.edits[${index}].file`, `the runner writes ${edit.file} after the edits (claudeMd, userClaudeMd or skills): edit it there`);
		}
		return result;
	});

	return {
		name,
		dir,
		task: {
			repo: resolve(dir, string(task.repo, 'spec.task.repo')),
			base: optional(task.base, 'spec.task.base', string) ?? 'HEAD',
			...(task.category === undefined || task.category === null ? {} : { category: string(task.category, 'spec.task.category') }),
			...(task.summary === undefined || task.summary === null ? {} : { summary: string(task.summary, 'spec.task.summary') }),
			...(prompt === undefined ? {} : { prompt }),
			...(promptFile === undefined ? {} : { promptFile: resolve(dir, promptFile) }),
			timeoutSec: optional(task.timeoutSec, 'spec.task.timeoutSec', (value, field) => number(value, field, 1)) ?? 900,
			...(task.setup === undefined || task.setup === null ? {} : { setup: setupOf(task.setup) }),
			acceptance: {
				command: string(acceptance.command, 'spec.task.acceptance.command'),
				timeoutSec: optional(acceptance.timeoutSec, 'spec.task.acceptance.timeoutSec', (value, field) => number(value, field, 1)) ?? 300,
				...infraExitCodeOf(acceptance.infraExitCode),
				...passEnvOf(acceptance.passEnv, 'spec.task.acceptance.passEnv'),
				...failedPatternOf(acceptance.failedPattern)
			},
			...(container === undefined ? {} : { container }),
			...(hiddenTests === undefined ? {} : { hiddenTests }),
			...(task.services === undefined || task.services === null ? {} : { services: servicesOf(task.services) }),
			// Only the opt-out is kept: the mirror is the default.
			...(mirror === false ? { mirror } : {})
		},
		budget: {
			perRunUsd: number(budget.perRunUsd, 'spec.budget.perRunUsd', 0.000001),
			perEvalUsd: number(budget.perEvalUsd, 'spec.budget.perEvalUsd', 0.000001),
			...(gradersUsd === undefined ? {} : { gradersUsd })
		},
		runs,
		configs,
		...(graders === undefined ? {} : { graders }),
		...(spec.commands === undefined || spec.commands === null ? {} : { commands: commandsOf(spec.commands) }),
		...(spec.expectations === undefined ? {} : { expectations: expectationsOf(spec.expectations, 'spec.expectations') })
	};
}

// Reads the file, expands its `${NAME}` variables (vars.ts), validates it and loads the prompt text. The prompt is then always in `task.prompt`.
export function loadSpec(path: string): Spec {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new SpecError(`${path}: ${code ? `cannot read the file (${code})` : 'not valid JSON'}`);
	}
	const config = loadConfig();
	const spec = validateSpec(expandVars(raw, specVars(config), path), dirname(resolve(path)));
	// The rules of the config file go into the spec, so eval.json keeps them and a recompute never reads the file again.
	if (config.expectations !== undefined) {
		try {
			parseExpectations(config.expectations, 'config file expectations');
			if ((config.expectations as RawExpectation[]).length) spec.fileExpectations = config.expectations as RawExpectation[];
		} catch (error) {
			throw new SpecError((error as Error).message);
		}
	}
	if (spec.task.promptFile !== undefined) {
		try {
			spec.task.prompt = readFileSync(spec.task.promptFile, 'utf8');
		} catch {
			throw new SpecError(`spec.task.promptFile: cannot read ${spec.task.promptFile}`);
		}
	}
	return spec;
}
