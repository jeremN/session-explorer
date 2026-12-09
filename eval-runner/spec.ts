// Loads and validates an eval spec. Every error names the field and carries exit code 2.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

import type { CommandPatterns } from '../core/config.ts';
import { parseExpectations } from '../session-explorer/expect.ts';
import type { RawExpectation } from '../session-explorer/expect.ts';
import { expandVars, runnerConfig, specVars } from './vars.ts';
import { z } from 'zod';

import { isObject } from '../core/guards.ts';
import { dispatch, parseOrThrow } from '../core/zod.ts';
import { SpecError } from './spec-error.ts';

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
	task: { repo: string; base: string; category?: string; summary?: string; prompt?: string; promptFile?: string; timeoutSec: number; setup?: { command: string; timeoutSec: number }; acceptance: { command: string; timeoutSec: number; infraExitCode?: number; passEnv?: string[]; failedPattern?: string }; container?: CheckContainer; hiddenTests?: { commit: string; paths: string[] }; services?: Service[]; mirror?: false; oracle?: string };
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

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The runner sets these for the agent: a service must not replace them.
const RESERVED_ENV = new Set(['PATH', 'HOME', 'PWD', 'USER', 'TMPDIR', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy']);

export type CheckContainer = { image: string; memory: string; cpus: number; env: Record<string, string>; setup?: { command: string; timeoutSec: number } };

const SLUG = /^[a-z0-9-]+$/;

// A heading written /source/flags is a regular expression. Any other heading is a text. Throws on a bad expression.
export function headingRegex(heading: string): RegExp | undefined {
	const match = /^\/(.+)\/([a-z]*)$/s.exec(heading);
	if (!match) return undefined;
	if (!/^[imsu]*$/.test(match[2])) throw new SyntaxError(`flags ${match[2]}`);
	return new RegExp(match[1], match[2]);
}

// The schemas of a spec. Every message names what the field must be. A value that is null counts as absent, as before.
const say = (context: z.RefinementCtx, path: PropertyKey[], message: string) => context.addIssue({ code: 'custom', path, message });
const object = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape, { error: (issue) => (issue.code === 'unrecognized_keys' ? 'unknown field' : 'required object') });
const opt = <Schema extends z.ZodType>(schema: Schema) => schema.nullish();
const str = z.string({ error: 'required string' }).min(1, 'required string');
const bool = z.boolean({ error: 'required boolean' });
const num = (min: number, max = Infinity, integer = false) => {
	const message = `required ${integer ? 'integer' : 'number'}${max === Infinity ? ` above ${min}` : ` from ${min} to ${max}`}`;
	return z.number({ error: message }).refine((value) => Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)), message);
};
const strs = z.array(str, { error: 'required array of strings' });
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const variables = strs.superRefine((names, context) => {
	const bad = names.find((name) => !VARIABLE.test(name));
	if (bad !== undefined) say(context, [], `${bad} is not a variable name`);
});
const validRegex = (source: string, flags?: string) => {
	try {
		new RegExp(source, flags);
		return true;
	} catch {
		return false;
	}
};
const regex = str.superRefine((source, context) => {
	if (!validRegex(source)) say(context, [], `${source} is not a valid regular expression`);
});
const slug = str.regex(SLUG, 'must match [a-z0-9-]+');
// The names of a list are unique: the message names the duplicate.
const uniqueNames = (message: (name: string) => string) => (entries: { name: string }[], context: z.RefinementCtx) => {
	const seen = new Set<string>();
	entries.forEach((entry, index) => {
		if (seen.has(entry.name)) say(context, [index, 'name'], message(entry.name));
		seen.add(entry.name);
	});
};
const nonEmpty = <Item extends z.ZodType>(item: Item, message: string) => z.array(item, { error: message }).min(1, message);

// A command that prepares the clone before the agent starts, for example `pnpm install --frozen-lockfile`.
const setupSchema = object({ command: str, timeoutSec: opt(num(1)) }).transform((setup) => ({ command: setup.command, timeoutSec: setup.timeoutSec ?? 600 }));

const envSchema = (reserved: boolean) =>
	z
		.record(z.string(), z.unknown(), { error: 'required object' })
		.superRefine((env, context) => {
			for (const [key, value] of Object.entries(env)) {
				if (!ENV_NAME.test(key)) return say(context, [key], 'must be a variable name');
				if (reserved && RESERVED_ENV.has(key)) return say(context, [key], 'the runner sets this variable');
				if (typeof value !== 'string') return say(context, [key], 'required string');
			}
		})
		.transform((env) => env as Record<string, string>);

const serviceSchema = object({
	// The name is the network alias of the service in a container run: one DNS label.
	name: str.regex(/^[a-z][a-z0-9-]{0,30}$/, 'must match [a-z][a-z0-9-]{0,30}'),
	ready: strs.refine((ready) => ready.length > 0, 'required non-empty array: the command that succeeds once the service answers'),
	agentEnv: envSchema(true).refine((env) => Object.keys(env).length > 0, 'required non-empty object'),
	tmpfs: opt(
		strs.superRefine((paths, context) => {
			const bad = paths.find((path) => !path.startsWith('/'));
			if (bad !== undefined) say(context, [], `${bad} must be an absolute path`);
		})
	),
	env: opt(envSchema(false)),
	capAdd: opt(
		strs.superRefine((caps, context) => {
			const bad = caps.find((cap) => !/^[A-Z_]+$/.test(cap) || cap === 'ALL' || cap === 'SYS_ADMIN' || cap === 'NET_ADMIN');
			if (bad !== undefined) say(context, [], `${bad}: name one capability, not ALL, SYS_ADMIN or NET_ADMIN`);
		})
	),
	image: str,
	port: num(1, 65535, true)
}).transform(({ name, image, port, env, tmpfs, capAdd, ready, agentEnv }): Service => ({ name, image, port, ...(env ? { env } : {}), ...(tmpfs ? { tmpfs } : {}), ...(capAdd ? { capAdd } : {}), ready, agentEnv }));
const servicesSchema = nonEmpty(serviceSchema, 'required non-empty array').superRefine(uniqueNames((name) => `${name} is taken`)).superRefine((services, context) => {
	services.forEach((service, index) => {
		if (service.name === 'eval-proxy') say(context, [index, 'name'], `${service.name} is taken`);
	});
});

const acceptanceSchema = object({
	command: str,
	timeoutSec: opt(num(1)),
	// The exit code by which the acceptance command says that it failed before it judged the agent. 0 and 1 are taken.
	infraExitCode: opt(z.unknown().refine((code) => Number.isInteger(code) && (code as number) >= 2 && (code as number) <= 255, 'an integer from 2 to 255')),
	// Names of host variables that the command gets besides HOST_ENV (exec.ts).
	passEnv: opt(variables),
	// The regex that finds the names of the failing tests in the output of the check. The alternative with nothing always
	// matches, so the match tells the number of groups.
	failedPattern: opt(
		str.superRefine((source, context) => {
			if (!validRegex(source)) say(context, [], `${source} is not a valid regular expression`);
			else if (new RegExp(`${source}|`).exec('')!.length < 2) say(context, [], 'needs a group: it is the name of the test');
		})
	)
}).transform(({ command, timeoutSec, infraExitCode, passEnv, failedPattern }) => ({
	command,
	timeoutSec: timeoutSec ?? 300,
	...(infraExitCode === undefined || infraExitCode === null ? {} : { infraExitCode: infraExitCode as number }),
	...(passEnv ? { passEnv } : {}),
	...(failedPattern ? { failedPattern } : {})
}));

// The container of the acceptance command and of the graders with `container: true` (check-container.ts). `setup`
// replaces task.setup for their clone: it can install the binaries of Linux.
const checkContainerSchema = object({
	image: str.superRefine((image, context) => {
		if (!/^[A-Za-z0-9]/.test(image)) say(context, [], `${image} is not an image name`);
	}),
	memory: opt(str.regex(/^[1-9][0-9]*[mg]$/, 'a number of megabytes or gigabytes, such as 512m or 4g')),
	cpus: opt(num(0.01)),
	env: opt(
		z.record(z.string(), z.unknown(), { error: 'required object' }).superRefine((env, context) => {
			for (const [name, text] of Object.entries(env)) {
				if (!VARIABLE.test(name)) return say(context, [], `${name} is not a variable name`);
				// The client reads each value from its own environment: these names would change the client or the runner.
				if (/^(PATH|HOME|EVAL_.*|DOCKER_.*)$/.test(name)) return say(context, [], `${name} belongs to the runner`);
				if (typeof text !== 'string') return say(context, [name], 'required string');
			}
		})
	),
	setup: opt(setupSchema)
}).transform(({ image, memory, cpus, env, setup }): CheckContainer => ({ image, memory: memory ?? '4g', cpus: cpus ?? 2, env: (env ?? {}) as Record<string, string>, ...(setup ? { setup } : {}) }));

// A hidden test is written into the clone: it must stay inside it, and out of the git dir.
const hiddenTestsSchema = object({
	paths: strs.refine((paths) => paths.length > 0, 'required non-empty array').superRefine((paths, context) => {
		const bad = paths.find((path) => {
			const parts = path.split('/');
			return path.startsWith('/') || parts.includes('..') || parts.includes('') || parts[0] === '.git';
		});
		if (bad !== undefined) say(context, [], `${bad} must be a relative path inside the clone, outside .git`);
	}),
	commit: str
}).transform(({ commit, paths }) => ({ commit, paths }));

// A path that the runner writes or removes in the clone.
const outsideClone = (path: string) => {
	const parts = path.split('/');
	return path.startsWith('/') || parts.includes('..') || parts.includes('') || parts.includes('.') || parts[0] === '.git';
};
const clonePath = str.superRefine((path, context) => {
	if (outsideClone(path)) say(context, [], `${path} must be a relative path inside the clone, outside .git`);
});
const clonePaths = strs.superRefine((paths, context) => {
	const bad = paths.find(outsideClone);
	if (bad !== undefined) say(context, [], `${bad} must be a relative path inside the clone, outside .git`);
});

const heading = str.superRefine((text, context) => {
	try {
		headingRegex(text);
	} catch {
		say(context, [], `${text} is not a valid regular expression`);
	}
});
const EDIT_SCHEMAS = {
	replace: object({
		file: clonePath,
		flags: opt(
			str.refine((flags) => /^[msi]+$/.test(flags) && new Set(flags).size === flags.length, 'a combination of m, s and i')
		),
		replace: str,
		// An empty `with` deletes the match.
		with: z.string({ error: 'required string' }),
		count: opt(num(1, 1000, true))
	})
		.superRefine((edit, context) => {
			if (!validRegex(edit.replace, edit.flags ?? undefined)) say(context, ['replace'], `${edit.replace} is not a valid regular expression`);
		})
		.transform(({ file, replace, with: text, flags, count }): Edit => ({ file, replace, with: text, ...(flags === undefined || flags === null ? {} : { flags }), ...(count === undefined || count === null ? {} : { count }) })),
	moveSection: object({ file: clonePath, pointer: opt(str), after: opt(heading), before: opt(heading), moveSection: heading })
		.superRefine((edit, context) => {
			if ((edit.after == null) === (edit.before == null)) say(context, [], 'set exactly one of after and before');
		})
		.transform(({ file, moveSection, after, before, pointer }): Edit => ({ file, moveSection, ...(after == null ? { before: before! } : { after }), ...(pointer == null ? {} : { pointer }) })),
	removeSection: object({ file: clonePath, pointer: opt(str), removeSection: heading }).transform(({ file, removeSection, pointer }): Edit => ({ file, removeSection, ...(pointer == null ? {} : { pointer }) })),
	append: object({ file: clonePath, append: str, create: opt(bool) }).transform(({ file, append, create }): Edit => ({ file, append, ...(create === true ? { create: true } : {}) })),
	prepend: object({ file: clonePath, prepend: str, create: opt(bool) }).transform(({ file, prepend, create }): Edit => ({ file, prepend, ...(create === true ? { create: true } : {}) }))
} satisfies Record<(typeof EDIT_KINDS)[number], z.ZodType<Edit>>;
const editSchema = dispatch<Edit>((value) => {
	if (!isObject(value)) return 'required object';
	const kinds = EDIT_KINDS.filter((kind) => value[kind] !== undefined && value[kind] !== null);
	return kinds.length === 1 ? EDIT_SCHEMAS[kinds[0]] : `set exactly one of ${EDIT_KINDS.join(', ')}`;
});

const commandGraderSchema = object({
	name: slug,
	blind: opt(bool),
	timeoutSec: opt(num(1)),
	samples: opt(num(1, 5, true)),
	merge: opt(z.enum(['majority', 'union'], { error: 'must be one of majority, union' })),
	container: opt(bool),
	passEnv: opt(variables),
	agentContainer: opt(z.enum(['claude', 'codex'], { error: 'must be one of claude, codex' })),
	description: opt(str),
	kind: z.literal('command'),
	command: str
})
	.superRefine((grader, context) => {
		if (grader.container && grader.passEnv) say(context, ['passEnv'], 'no host variable enters a container: use spec.task.container.env');
		if (grader.agentContainer && grader.container) say(context, ['agentContainer'], 'a grader runs in one container: remove container or agentContainer');
		if (grader.agentContainer && grader.passEnv) say(context, ['passEnv'], 'no host variable enters a container: the runner gives the login of the agent');
	})
	.transform(
		(grader): Grader => ({
			name: grader.name,
			...(grader.description == null ? {} : { description: grader.description }),
			kind: 'command',
			command: grader.command,
			timeoutSec: grader.timeoutSec ?? 1800,
			blind: grader.blind !== false,
			...(grader.samples == null ? {} : { samples: grader.samples }),
			...(grader.merge == null ? {} : { merge: grader.merge }),
			...(grader.passEnv ? { passEnv: grader.passEnv } : {}),
			...(grader.container ? { container: true as const } : {}),
			...(grader.agentContainer ? { agentContainer: grader.agentContainer } : {})
		})
	);
const patternRuleSchema = object({ paths: opt(regex), name: slug, pattern: regex, severity: str }).transform(({ name, pattern, paths, severity }): PatternRule => ({ name, pattern, ...(paths == null ? {} : { paths }), severity }));
const requiredPathSchema = object({ name: slug, paths: regex, severity: str }).transform(({ name, paths, severity }): RequiredPath => ({ name, paths, severity }));
const patternGraderSchema = object({ name: slug, description: opt(str), kind: z.literal('pattern'), rules: opt(z.array(patternRuleSchema, { error: 'required array' })), require: opt(z.array(requiredPathSchema, { error: 'required array' })) })
	.superRefine((grader, context) => {
		// The rules and the required paths share their names.
		const seen = new Set<string>();
		for (const list of ['rules', 'require'] as const) {
			(grader[list] ?? []).forEach((entry, index) => {
				if (seen.has(entry.name)) say(context, [list, index, 'name'], `duplicate name "${entry.name}"`);
				seen.add(entry.name);
			});
		}
		if (!grader.rules?.length && !grader.require?.length) say(context, [], 'a pattern grader needs at least one entry in rules or require');
	})
	.transform((grader): Grader => ({ name: grader.name, ...(grader.description == null ? {} : { description: grader.description }), kind: 'pattern', rules: grader.rules ?? [], require: grader.require ?? [] }));
const graderSchema = dispatch<Grader>((value) => {
	const kind = isObject(value) ? value.kind : undefined;
	if (kind === 'command') return commandGraderSchema;
	if (kind === 'pattern') return patternGraderSchema;
	return z.unknown().superRefine((_, context) => say(context, ['kind'], 'must be one of command, pattern')) as unknown as z.ZodType<Grader>;
});

// The field rules that another file format reuses (calibration.ts): one copy of each rule and of its messages.
export const specParts = { object, opt, str, num, bool, slug, nonEmpty, uniqueNames, say, setupSchema, checkContainerSchema, graderSchema };

const commandsSchema = object({ test: opt(z.array(regex, { error: 'required array of strings' })), types: opt(z.array(regex, { error: 'required array of strings' })), lint: opt(z.array(regex, { error: 'required array of strings' })), build: opt(z.array(regex, { error: 'required array of strings' })) }).transform((commands) => {
	const result: CommandPatterns = {};
	for (const name of ['test', 'types', 'lint', 'build'] as const) if (commands[name]) result[name] = commands[name];
	return result;
});

const instructionSchema = object({ text: str.optional(), file: str.optional() }).superRefine((md, context) => {
	if ((md.text === undefined) === (md.file === undefined)) say(context, [], 'set exactly one of text and file');
});
const objectOrPath = z.unknown().superRefine((value, context) => {
	if (value === undefined || value === null) return;
	if (typeof value === 'string') {
		if (value === '') say(context, [], 'required string');
	} else if (!isObject(value)) say(context, [], 'required object or file path');
});

// One config of a spec. `dir` resolves its file paths.
const configSchema = (dir: string) =>
	object({
		name: slug,
		description: opt(str),
		model: opt(str),
		claudeMd: opt(instructionSchema),
		userClaudeMd: opt(instructionSchema),
		appendSystemPrompt: opt(str),
		settings: objectOrPath.optional(),
		mcpConfig: objectOrPath.optional(),
		skills: opt(strs),
		plugins: opt(strs),
		remove: opt(clonePaths),
		files: opt(
			z.record(z.string(), instructionSchema, { error: 'required object of path to { text } or { file }' }).superRefine((files, context) => {
				const bad = Object.keys(files).find(outsideClone);
				if (bad !== undefined) say(context, [], `${bad} must be a relative path inside the clone, outside .git`);
			})
		),
		edits: opt(nonEmpty(editSchema, 'required non-empty array')),
		allowedTools: opt(strs),
		disallowedTools: opt(strs),
		permissionMode: opt(z.enum(PERMISSION_MODES, { error: `must be one of ${PERMISSION_MODES.join(', ')}` })),
		bare: opt(bool),
		sandbox: opt(bool),
		agent: opt(z.enum(AGENT_NAMES, { error: `must be one of ${AGENT_NAMES.join(', ')}` })),
		price: opt(object({ input: num(0), output: num(0), cacheRead: opt(num(0, 1)) })),
		container: opt(bool),
		containerEnv: opt(variables),
		containerAllow: opt(
			strs.superRefine((hosts, context) => {
				const bad = hosts.find((host) => !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host));
				if (bad !== undefined) say(context, [], `${bad} is not a host name or *.domain`);
			})
		),
		effort: z.unknown().optional(),
		expectations: z.unknown().optional()
	})
		.transform((config, context): Config => {
			const result: Config = { name: config.name, ...(config.description == null ? {} : { description: config.description }) };
			if (config.model != null) result.model = config.model;
			for (const key of ['claudeMd', 'userClaudeMd'] as const) {
				const md = config[key];
				if (md) result[key] = md.text !== undefined ? { text: md.text } : { file: resolve(dir, md.file!) };
			}
			if (config.appendSystemPrompt != null) result.appendSystemPrompt = config.appendSystemPrompt;
			for (const key of ['settings', 'mcpConfig'] as const) {
				const value = config[key];
				if (value === undefined || value === null) continue;
				result[key] = typeof value === 'string' ? resolve(dir, value) : (value as Record<string, unknown>);
			}
			for (const key of ['skills', 'plugins'] as const) if (config[key]) result[key] = config[key].map((path) => resolve(dir, path));
			if (config.remove) result.remove = config.remove;
			if (config.files) result.files = Object.fromEntries(Object.entries(config.files).map(([path, entry]) => [path, entry.text !== undefined ? { text: entry.text } : { file: resolve(dir, entry.file!) }]));
			if (config.edits) result.edits = config.edits;
			for (const key of ['allowedTools', 'disallowedTools'] as const) if (config[key]) result[key] = config[key];
			if (config.permissionMode != null) result.permissionMode = config.permissionMode;
			if (config.bare != null) result.bare = config.bare;
			if (config.sandbox != null) result.sandbox = config.sandbox;
			if (config.agent != null && config.agent !== 'claude') result.agent = config.agent;
			if (config.price) result.price = { input: config.price.input, output: config.price.output, ...(config.price.cacheRead == null ? {} : { cacheRead: config.price.cacheRead }) };
			if (config.container) result.container = true;
			if (config.containerEnv) {
				if (!result.container) say(context, ['containerEnv'], 'only for a config with container: true');
				result.containerEnv = config.containerEnv;
			}
			if (config.containerAllow) {
				if (!result.container) say(context, ['containerAllow'], 'only for a config with container: true');
				result.containerAllow = config.containerAllow;
			}
			if (config.effort !== undefined && config.effort !== null) {
				const agent = result.agent ?? 'claude';
				if (agent === 'opencode') say(context, ['effort'], 'opencode has no effort flag: name a variant in the model, provider/model#variant');
				else if (!(EFFORTS[agent] as readonly unknown[]).includes(config.effort)) say(context, ['effort'], `must be one of ${EFFORTS[agent].join(', ')} for ${agent}`);
				else result.effort = config.effort as Effort;
			}
			// Claude Code in a container: the container is the boundary. Its Linux sandbox needs bubblewrap, which a container
			// with no privilege does not give. A plugin folder is on this machine, out of the container.
			if (result.container && !result.agent) {
				if (result.sandbox) say(context, ['sandbox'], 'a Claude config in a container has no sandbox: the container is the boundary');
				if (result.plugins?.length) say(context, ['plugins'], 'a plugin folder is on this machine, and the container does not see it');
			}
			if (result.price && result.agent !== 'codex') say(context, ['price'], 'only codex needs a price: the other agents give their cost');
			if (result.agent) {
				for (const key of CLAUDE_ONLY) if (result[key] !== undefined) say(context, [key], `a Claude Code option: agent ${result.agent} has none`);
				// Codex always runs its shell in its workspace-write sandbox. opencode has no sandbox: the spec must say it knows.
				if (result.agent === 'codex' && result.sandbox === false) say(context, ['sandbox'], 'codex always runs in its workspace-write sandbox');
				// Grok runs in its `workspace` sandbox profile, on this machine only: the image holds no Grok.
				if (result.agent === 'grok' && result.sandbox === false) say(context, ['sandbox'], 'grok always runs in its workspace sandbox profile');
				if (result.agent === 'grok' && result.container) say(context, ['container'], 'grok does not run in a container: the image holds no Grok');
				if (result.agent === 'opencode' && !result.container && result.sandbox !== false) say(context, ['sandbox'], 'opencode has no sandbox: its shell runs on this machine, outside the clone. Set container: true, or sandbox: false to accept that');
				// Without a model, opencode takes the last model of the user (~/.local/state/opencode/model.json).
				if (result.agent === 'opencode' && !result.model) say(context, ['model'], 'opencode needs a model, as provider/model');
			}
			if (config.expectations !== undefined) result.expectations = config.expectations as RawExpectation[];
			return result;
		});

const specSchema = (dir: string) =>
	object({
		name: slug,
		task: object({
			prompt: opt(str),
			promptFile: opt(str),
			mirror: opt(z.boolean({ error: 'true or false' })),
			acceptance: acceptanceSchema,
			container: opt(checkContainerSchema),
			hiddenTests: opt(hiddenTestsSchema),
			repo: str,
			base: opt(str),
			category: opt(str),
			summary: opt(str),
			timeoutSec: opt(num(1)),
			setup: opt(setupSchema),
			services: opt(servicesSchema),
			oracle: opt(str)
		})
			.superRefine((task, context) => {
				if ((task.prompt == null) === (task.promptFile == null)) say(context, ['prompt'], 'set exactly one of prompt and promptFile');
				if (task.container && task.acceptance.passEnv) say(context, ['acceptance', 'passEnv'], 'no host variable enters a container: use spec.task.container.env');
			})
			.transform((task): Spec['task'] => ({
				repo: resolve(dir, task.repo),
				base: task.base ?? 'HEAD',
				...(task.category == null ? {} : { category: task.category }),
				...(task.summary == null ? {} : { summary: task.summary }),
				...(task.prompt == null ? {} : { prompt: task.prompt }),
				...(task.promptFile == null ? {} : { promptFile: resolve(dir, task.promptFile) }),
				timeoutSec: task.timeoutSec ?? 900,
				...(task.setup ? { setup: task.setup } : {}),
				acceptance: task.acceptance,
				...(task.container ? { container: task.container } : {}),
				...(task.hiddenTests ? { hiddenTests: task.hiddenTests } : {}),
				...(task.services ? { services: task.services } : {}),
				// A reference solution: a patch at the base. Only eval:oracle reads it, never the agent.
				...(task.oracle == null ? {} : { oracle: resolve(dir, task.oracle) }),
				// Only the opt-out is kept: the mirror is the default.
				...(task.mirror === false ? { mirror: false as const } : {})
			})),
		budget: object({ perRunUsd: num(0.000001), perEvalUsd: num(0.000001), gradersUsd: opt(num(0.000001)) }).transform(({ perRunUsd, perEvalUsd, gradersUsd }) => ({ perRunUsd, perEvalUsd, ...(gradersUsd == null ? {} : { gradersUsd }) })),
		graders: opt(nonEmpty(graderSchema, 'required non-empty array').superRefine(uniqueNames((name) => `duplicate name "${name}"`))),
		runs: opt(num(1, 20, true)),
		configs: z
			.array(configSchema(dir), { error: 'required array of 1 to 8 configs' })
			.min(1, 'required array of 1 to 8 configs')
			.max(8, 'required array of 1 to 8 configs')
			.superRefine(uniqueNames((name) => `duplicate config name "${name}"`)),
		commands: opt(commandsSchema),
		expectations: z.unknown().optional()
	})
		.superRefine((spec, context) => {
			spec.graders?.forEach((grader, index) => {
				if (grader.kind === 'command' && grader.container && !spec.task.container) say(context, ['graders', index, 'container'], 'needs spec.task.container');
			});
		})
		.transform(
			(spec): Spec => ({
				name: spec.name,
				dir,
				task: spec.task,
				budget: spec.budget,
				runs: spec.runs ?? 3,
				configs: spec.configs,
				...(spec.graders ? { graders: spec.graders } : {}),
				...(spec.commands ? { commands: spec.commands } : {}),
				...(spec.expectations === undefined ? {} : { expectations: spec.expectations as RawExpectation[] })
			})
		);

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
		if ('projects' in entry) throw new SpecError(`${at}[${index}].projects: only the config file filters rules by project`);
	});
	return entries;
}

// The container mounts the spec folder. The folders are compared by identity: two spellings, or a link, can be one folder.
// `at`: the field that mounts the folder, for the message. A calibration file (calibration.ts) mounts its folder too.
export function checkSpecFolder(dir: string, at = 'spec.task.container') {
	const folder = statSync(dir, { throwIfNoEntry: false });
	for (const [name, start] of [['home folder', homedir()], ['temporary folder', tmpdir()]]) {
		for (let path = realpathSync(start); folder; path = dirname(path)) {
			const parent = statSync(path);
			if (parent.dev === folder.dev && parent.ino === folder.ino) throw new SpecError(`${at}: the folder of the file holds the ${name}, and the container mounts it: move the file to a folder of its own`);
			if (path === dirname(path)) break;
		}
	}
}

export function validateSpec(raw: unknown, dir: string): Spec {
	const spec = parseOrThrow(specSchema(dir), raw, 'spec', (message) => new SpecError(message));
	if (spec.task.container) checkSpecFolder(dir);
	spec.configs.forEach((config, index) => {
		const at = `spec.configs[${index}]`;
		if (config.expectations !== undefined) config.expectations = expectationsOf(config.expectations, `${at}.expectations`);
		// The runner writes these files after the edits, so an edit of one of them would be lost.
		const later = [...(config.claudeMd ? [config.agent ? 'AGENTS.md' : 'CLAUDE.md'] : []), ...(config.userClaudeMd ? ['CLAUDE.local.md'] : [])];
		const skillDirs = (config.skills ?? []).map((skill) => `.claude/skills/${basename(skill)}`);
		for (const [position, edit] of (config.edits ?? []).entries()) {
			if (later.includes(edit.file) || skillDirs.some((target) => edit.file === target || edit.file.startsWith(`${target}/`))) throw new SpecError(`${at}.edits[${position}].file: the runner writes ${edit.file} after the edits (claudeMd, userClaudeMd or skills): edit it there`);
		}
	});
	if (spec.expectations !== undefined) spec.expectations = expectationsOf(spec.expectations, 'spec.expectations');
	return spec;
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
	const config = runnerConfig();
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
