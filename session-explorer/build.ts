// Session Explorer build: writes one index and one event file per session of Claude Code, Codex and opencode.
// Usage: node build.ts [--days 30] [--projects <regex>] [--agent <names>] [--waste] [--serve] [--port 4173]
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { loadConfig, traceTasks } from '../context-tracer/tracer.ts';
import type { TaskSpan } from '../context-tracer/tracer.ts';
import { claudeReader } from '../readers/claude.ts';
import { codexReader } from '../readers/codex.ts';
import { opencodeReader } from '../readers/opencode.ts';
import { AGENTS } from '../readers/reader.ts';
import type { AgentName, Reader, Unknown } from '../readers/reader.ts';
import { allowedHost, handleApi, withToken } from './api.ts';
import { behaviorOf } from './behavior.ts';
import type { BehaviorMetrics } from './behavior.ts';
import { createLauncher, listSuites } from './launcher.ts';
import type { Launcher, Suite } from './launcher.ts';
import { parseSession } from './parse.ts';
import type { ParsedSession, SessionEvent } from './parse.ts';
import { RATES, costOf, modelKey } from './price.ts';
import type { Rate } from './price.ts';
import { createdMrs, mrMentions } from './mr.ts';
import type { MrMention } from './mr.ts';
import { findWaste, flattenFindings, totalsOf } from './waste.ts';
import type { SessionWaste } from './waste.ts';

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	// The edits.patch of a config with edits (eval-runner/edits.ts).
	'.patch': 'text/plain; charset=utf-8',
	// The output of a check (eval-runner/check.ts). No other log is served.
	'.log': 'text/plain; charset=utf-8'
};

export function priceEvents(events: SessionEvent[], rates: Record<string, Rate> = RATES): SessionEvent[] {
	return events.map((event) => (event.kind === 'llm' && event.tok && event.cost === undefined ? { ...event, cost: costOf(event.model ?? '', event.tok, rates) } : event));
}

// `behavior`: the counts of behavior.ts. The parsed events hold no full command, so the caller computes them from the rows.
export function summarizeSession(id: string, project: string, parsed: ParsedSession, tasks: Array<Pick<TaskSpan, 'brain' | 'verified' | 'check'>>, behavior?: BehaviorMetrics) {
	const requests = parsed.events.filter((event) => event.kind === 'llm' && event.tok);
	const sum = (pick: (event: SessionEvent) => number) => requests.reduce((total, event) => total + pick(event), 0);
	const fresh = sum((event) => event.tok!.fresh);
	const written = sum((event) => event.tok!.cw5m + event.tok!.cw1h);
	const read = sum((event) => event.tok!.cr);
	const output = sum((event) => event.tok!.out);
	const input = fresh + written + read;
	const verdicts = (verdict: TaskSpan['brain']) => tasks.filter((task) => task.brain === verdict).length;
	const count = (keep: (event: SessionEvent) => boolean) => parsed.events.filter(keep).length;
	return {
		id,
		project,
		branch: parsed.branch,
		title: parsed.title,
		start: parsed.start,
		activeSec: Math.round(parsed.events.at(-1)!.ta),
		events: parsed.events.length,
		llmRequests: requests.length,
		cost: Math.round(sum((event) => event.cost ?? 0) * 100) / 100,
		unpricedRequests: requests.filter((event) => event.cost == null).length,
		billedTokens: fresh + written + output,
		cacheReadShare: input === 0 ? 0 : Math.round((read / input) * 100) / 100,
		errors: count((event) => event.kind === 'error'),
		interrupts: count((event) => event.kind === 'interrupt'),
		refusals: count((event) => event.refusal === 'user'),
		denials: count((event) => event.refusal === 'system'),
		outages: count((event) => event.refusal === 'outage'),
		subagents: parsed.agents.length,
		tasks: { before: verdicts('before'), after: verdicts('after'), never: verdicts('never'), verified: tasks.filter((task) => task.verified).length, failed: tasks.filter((task) => task.check === 'failed').length },
		mrs: [] as string[],
		...(behavior ? { behavior } : {})
	};
}

// `/data/...` is read in `outDir`, `/evals/...` in `evalDir`, everything else in `viewerDir`. A path that leaves its root is refused.
export function resolveRequest(url: string, viewerDir: string, outDir: string, evalDir: string): string | undefined {
	let path: string;
	try {
		path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
		// The URL parser folds `/evals/../x` into `/x`. A request that names `..` is refused, not rerouted.
		if (decodeURIComponent(url.split(/[?#]/)[0]).split('/').includes('..')) return undefined;
	} catch {
		return undefined;
	}
	const [root, relative] = path.startsWith('/data/')
		? [outDir, path.slice('/data/'.length)]
		: path.startsWith('/evals/')
			? [evalDir, path.slice('/evals/'.length)]
			: [viewerDir, path === '/' ? 'index.html' : path.slice(1)];
	const file = resolve(root, relative);
	if (!file.startsWith(resolve(root) + sep)) return undefined;
	// A symlink inside the root can point outside it. Compare the real paths when the file exists.
	try {
		return realpathSync(file).startsWith(realpathSync(root) + sep) ? file : undefined;
	} catch {
		return file;
	}
}

export { allowedHost };

export function createApp({ viewerDir, outDir, evalDir, launcher, suites, token }: { viewerDir: string; outDir: string; evalDir: string; launcher: Launcher; suites: () => Suite[]; token: string }): Server {
	const server = createServer(async (request, response) => {
		const { port } = server.address() as AddressInfo;
		if (!allowedHost(request.headers.host, port)) {
			response.writeHead(403).end('Forbidden');
			return;
		}
		if (await handleApi(request, response, { launcher, suites, token, port })) return;
		const file = resolveRequest(request.url ?? '/', viewerDir, outDir, evalDir);
		const type = file && MIME[extname(file)];
		// Only the viewer runs in the page. A page or a script of the results would have its origin, so it could read the token.
		const inViewer = file?.startsWith(resolve(viewerDir) + sep);
		const result = file && (['.json', '.patch'].includes(extname(file)) || (basename(file) === 'acceptance.log' && file.startsWith(resolve(evalDir) + sep)));
		if (!file || !type || !existsSync(file) || (!inViewer && !result)) {
			response.writeHead(404).end('Not found');
			return;
		}
		const headers = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
		if (file === join(resolve(viewerDir), 'index.html')) {
			// No other site can frame the launch button.
			response.writeHead(200, { ...headers, 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }).end(withToken(readFileSync(file, 'utf8'), token));
			return;
		}
		response.writeHead(200, headers);
		createReadStream(file).pipe(response);
	});
	return server;
}

function serve(viewerDir: string, outDir: string, evalDir: string, port: number) {
	// The config and the specs are read at each request: an edit shows without a restart.
	const suites = () => listSuites(loadConfig(), evalDir);
	const launcher = createLauncher({ suites, outDir: evalDir });
	const server = createApp({ viewerDir, outDir, evalDir, launcher, suites, token: randomBytes(32).toString('hex') });
	server.on('error', (error: NodeJS.ErrnoException) => {
		// No fallback to another port: a silent port change hides which server answers.
		console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Stop the other server or pass --port.` : error.message);
		process.exit(1);
	});
	server.listen(port, '127.0.0.1', () => {
		console.log(`Session Explorer: http://127.0.0.1:${port}`);
		// The campaign outlives the server: it ends after its current run.
		for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
			process.once(signal, () => {
				launcher.close();
				process.exit(code);
			});
		}
	});
}

const dollars = (value: number) => Math.round(value * 100) / 100;

// Who reads the sessions, which ones count, and the time that the window and the output start from.
export type BuildOptions = { readers: Reader[]; outDir: string; days: number; projects: RegExp; now: number; rates?: Record<string, Rate> };
// A row of another agent than Claude Code also says which agent, which program started it, what it does not say, and whether a cost was computed (`apiPrice`).
type IndexRow = ReturnType<typeof summarizeSession> & { agent?: AgentName; apiPrice?: boolean; origin?: string; unknown?: Unknown[] };

// Writes index.json, waste.json and one file per session. `outDir` is deleted first.
export function buildSessions({ readers, outDir, days, projects, now, rates = RATES }: BuildOptions) {
	const cutoffMs = now - days * 86_400_000;
	const cutoff = new Date(cutoffMs).toISOString();

	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(join(outDir, 'sessions'), { recursive: true });

	const rows: IndexRow[] = [];
	const unpriced = new Set<string>();
	const wasted: SessionWaste[] = [];
	const created: Record<string, string[]> = {};
	const problemCount = new Map<string, number>();
	const onProblem = (message: string) => problemCount.set(message, (problemCount.get(message) ?? 0) + 1);
	for (const reader of readers) {
		const claude = reader.agent === 'claude';
		// Per agent: a mention in a session of another agent does not move a merge request.
		const mentions: Array<{ session: string; mentions: MrMention[] }> = [];
		// A session that started inside the window was written inside the window.
		for (const ref of reader.list({ projects, sinceMs: cutoffMs, onProblem })) {
			const { id, project } = ref;
			let session: ReturnType<Reader['read']>;
			try {
				session = reader.read(ref);
			} catch (error) {
				onProblem((error as Error).message);
				continue;
			}
			const { rows: entries, subagents, unknown = [] } = session;
			for (const message of session.problems ?? []) onProblem(message);
			const parsed = parseSession(entries, subagents);
			if (!parsed && unknown.length) onProblem(`${reader.agent}: a fork cannot be told from its copy, so it is not shown`);
			if (!parsed || parsed.start < cutoff) continue;
			const reported = new Set(parsed.events.flatMap((event, index) => (event.cost === undefined ? [] : [index])));
			parsed.events = priceEvents(parsed.events, rates);
			const apiPrice = parsed.events.some((event, index) => event.kind === 'llm' && typeof event.cost === 'number' && !reported.has(index));
			for (const event of parsed.events) if (event.kind === 'llm' && event.cost === null) unpriced.add(modelKey(event.model ?? ''));
			const { tasks } = traceTasks(entries);
			const other = claude ? {} : { agent: reader.agent, ...(apiPrice ? { apiPrice } : {}), ...(ref.origin ? { origin: ref.origin } : {}), ...(unknown.length ? { unknown } : {}) };
			rows.push({ ...summarizeSession(id, project, parsed, tasks, behaviorOf(entries).metrics), ...other });
			mentions.push({ session: id, mentions: mrMentions(entries) });
			// The waste table compares with the cache prices and lifetimes of Claude Code.
			if (claude) wasted.push({ session: id, project, title: parsed.title, start: parsed.start, ...findWaste(parsed.events, parsed.agents) });
			writeFileSync(join(outDir, 'sessions', `${id}.json`), JSON.stringify({ id, title: parsed.title, agents: parsed.agents, events: parsed.events, tasks }));
		}
		Object.assign(created, createdMrs(mentions));
	}
	rows.sort((a, b) => b.start.localeCompare(a.start));
	for (const row of rows) row.mrs = created[row.id] ?? [];
	const problems = [...problemCount].map(([message, n]) => (n > 1 ? `${message} (${n} files)` : message));
	const generatedAt = new Date(now).toISOString();
	const inDollars = ({ count, overWarm }: { count: number; overWarm: number }) => ({ count, overWarm: dollars(overWarm) });
	const totals = totalsOf(wasted);
	const waste = {
		coldResumes: { ...inDollars(totals.coldResumes), afterPrompt: inDollars(totals.coldResumes.afterPrompt) },
		invalidations: inDollars(totals.invalidations),
		loops: { ...totals.loops, costAtLeast: dollars(totals.loops.costAtLeast) },
		retries: { ...totals.retries, costAtLeast: dollars(totals.retries.costAtLeast) },
		subagents: { runs: totals.subagents.runs, cost: dollars(totals.subagents.cost) }
	};
	const index = { schema: 'harness/v1', tool: 'session-explorer', generatedAt, days, waste, ...(problems.length ? { problems } : {}), sessions: rows };
	writeFileSync(join(outDir, 'index.json'), JSON.stringify(index));

	// Private file: it holds error messages. Only the totals above follow the harness/v1 contract.
	const totalCost = dollars(rows.filter((row) => !row.agent).reduce((total, row) => total + row.cost, 0));
	writeFileSync(join(outDir, 'waste.json'), JSON.stringify({ generatedAt, days, totalCost, ...flattenFindings(wasted) }));
	return { rows, waste, totalCost, unpriced, problems };
}

const USAGE = 'Usage: node session-explorer/build.ts [--days 30] [--projects <regex>] [--agent claude,codex,opencode] [--waste] [--serve] [--port 4173]';
const READERS: Record<AgentName, () => Reader> = { claude: () => claudeReader(), codex: () => codexReader(), opencode: () => opencodeReader() };

export function agentsOf(value: unknown, at: string): AgentName[] {
	const names = typeof value === 'string' ? value.split(',').map((name) => name.trim()) : value;
	if (!Array.isArray(names) || names.length === 0) throw new Error(`${at}: a list of agents, among ${AGENTS.join(', ')}`);
	for (const name of names) if (!AGENTS.includes(name)) throw new Error(`${at}: unknown agent ${name}. Known: ${AGENTS.join(', ')}`);
	return AGENTS.filter((name) => names.includes(name));
}

// `prices` of the config adds models to the public list of Anthropic, or replaces one. Same form as the `price` of an eval config.
export function ratesOf(prices: unknown): Record<string, Rate> {
	if (prices === undefined) return RATES;
	if (typeof prices !== 'object' || prices === null || Array.isArray(prices)) throw new Error('prices: an object of models');
	const rates = { ...RATES };
	for (const [model, price] of Object.entries(prices as Record<string, any>)) {
		const number = (field: string, max = Infinity) => {
			const value = price?.[field];
			if (typeof value !== 'number' || !(value >= 0 && value <= max)) throw new Error(`prices.${model}.${field}: a number${max === 1 ? ' from 0 to 1, the share of the input price' : ', in dollars per million tokens'}`);
			return value;
		};
		rates[modelKey(model)] = { input: number('input'), output: number('output'), ...(price?.cacheRead === undefined ? {} : { cacheRead: number('cacheRead', 1) }) };
	}
	return rates;
}

function optionsOf(argv: string[]) {
	try {
		// Before anything is deleted: a flag that does not exist stops the build.
		const { values } = parseArgs({ args: argv.filter((arg) => arg !== '--'), options: { days: { type: 'string', default: '30' }, projects: { type: 'string' }, agent: { type: 'string' }, port: { type: 'string', default: '4173' }, waste: { type: 'boolean' }, serve: { type: 'boolean' }, help: { type: 'boolean' } } });
		if (values.help) {
			console.log(USAGE);
			process.exit(0);
		}
		const days = Number(values.days);
		if (!(days > 0)) throw new Error('--days: a number above 0');
		const config = loadConfig();
		const agents = values.agent !== undefined ? agentsOf(values.agent, '--agent') : config.agents !== undefined ? agentsOf(config.agents, 'agents') : [...AGENTS];
		return { ...values, days, projects: new RegExp(values.projects ?? config.projects ?? '.'), port: Number(values.port), readers: agents.map((name) => READERS[name]()), rates: ratesOf(config.prices) };
	} catch (error) {
		console.error(`${(error as Error).message}\n${USAGE}`);
		process.exit(2);
	}
}

function main() {
	const { days, projects, port, readers, rates, ...flags } = optionsOf(process.argv.slice(2));
	const outDir = join(import.meta.dirname, 'out');
	const viewerDir = join(import.meta.dirname, 'viewer');
	// Eval results live apart from `outDir`: the build deletes `outDir` at each run.
	const evalDir = join(import.meta.dirname, '..', 'eval-runner', 'out');
	const { rows, waste, totalCost, unpriced, problems } = buildSessions({ readers, outDir, days, projects, now: Date.now(), rates });

	console.log(`${rows.length} sessions written to ${outDir}`);
	for (const problem of problems) console.log(`Problem: ${problem}`);
	if (unpriced.size > 0) console.log(`Models without a price (cost not counted): ${[...unpriced].join(', ')}`);
	if (flags.waste) {
		const share = (value: number) => (totalCost === 0 ? '0 %' : `${Math.round((value / totalCost) * 100)} %`);
		console.log(`Waste of Claude Code in the last ${days} days, total cost ${totalCost} dollars`);
		const cold = waste.coldResumes;
		console.table([
			{ signal: 'cold resume: cost over a warm cache (upper limit)', count: cold.count, dollars: cold.overWarm, share: share(cold.overWarm) },
			{ signal: '  of which after a user prompt (reach of a prompt hook)', count: cold.afterPrompt.count, dollars: cold.afterPrompt.overWarm, share: share(cold.afterPrompt.overWarm) },
			{ signal: 'cache invalidation (pause under 5 min)', count: waste.invalidations.count, dollars: waste.invalidations.overWarm, share: share(waste.invalidations.overWarm) },
			{ signal: `error loop, at least (${waste.loops.sessions} sessions, ${waste.loops.errors} errors)`, count: waste.loops.count, dollars: waste.loops.costAtLeast, share: share(waste.loops.costAtLeast) },
			...Object.entries(waste.loops.byClass)
				.sort(([, a], [, b]) => b.costAtLeast - a.costAtLeast)
				.map(([cls, found]) => ({ signal: `  of which ${cls}`, count: found.count, dollars: dollars(found.costAtLeast), share: share(found.costAtLeast) })),
			{ signal: `retry streak, at least (${waste.retries.sessions} sessions, ${waste.retries.attempts} attempts, ${waste.retries.fixed} fixed; overlaps loops)`, count: waste.retries.count, dollars: waste.retries.costAtLeast, share: share(waste.retries.costAtLeast) },
			{ signal: 'subagent runs, raw cost, no verdict', count: waste.subagents.runs, dollars: waste.subagents.cost, share: share(waste.subagents.cost) }
		]);
		const delivering = rows.filter((row) => !row.agent && row.mrs.length > 0);
		const mrCount = delivering.reduce((total, row) => total + row.mrs.length, 0);
		const deliveringCost = dollars(delivering.reduce((total, row) => total + row.cost, 0));
		console.log(`Merge requests created: ${mrCount} in ${delivering.length} sessions. These sessions cost ${deliveringCost} dollars (${share(deliveringCost)} of the total).`);
	}
	if (flags.serve) serve(viewerDir, outDir, evalDir, port);
}

if (import.meta.main) main();
