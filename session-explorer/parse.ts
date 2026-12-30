// Turns the rows of one Claude Code session, subagents included, into a flat event list.
import { OUTAGE, classify, isUserPrompt } from '../context-tracer/tracer.ts';
import type { Knowledge } from '../context-tracer/tracer.ts';
import type { AgentMeta } from '../readers/reader.ts';
import type { Tokens } from './price.ts';
import { count, text } from '../core/guards.ts';
import type { Line } from '../core/guards.ts';

export type Kind = 'prompt' | 'llm' | 'tool' | 'edit' | 'error' | 'subagent' | 'interrupt';
export type SessionEvent = {
	t: string;
	ta: number;
	kind: Kind;
	agent: number;
	tool?: string;
	target?: string;
	node?: string;
	mark?: 'brain' | 'memory';
	msg?: string;
	// On an error: the user refused the call, or the permission system denied it.
	refusal?: 'user' | 'system' | 'outage';
	model?: string;
	tok?: Tokens;
	cost?: number | null;
};
export type ParsedSession = {
	title: string;
	start: string;
	branch?: string;
	// `launch`: the index of the event that started the subagent, absent when no row joins the subagent to a call.
	// `parent`: the agent number of the agent that started it, 0 for the main agent. It comes from the launch, else
	// from the reader. It is absent when neither tells it.
	// `handoff`: what the launch passed and what the subagent gave back, as sizes in characters, never as text.
	// `async`: the launch answered at once, so the size of the answer and the time are not those of the subagent.
	agents: Array<{ id: string; name: string; description?: string; launch?: number; parent?: number; handoff?: Handoff }>;
	events: SessionEvent[];
};
export type Handoff = { promptChars: number; resultChars?: number; durationMs?: number; toolUses?: number; async?: true };
type Call = Pick<SessionEvent, 'kind' | 'tool' | 'target' | 'node'>;
type Draft = Omit<SessionEvent, 'ta'>;

// A session stays idle for hours. A long gap counts as a short fixed one on the active-time axis.
const IDLE_GAP_SECONDS = 300;
const COLLAPSED_GAP_SECONDS = 20;
const TEXT_LIMIT = 200;
const TITLE_LIMIT = 80;
const PROMPT_LIMIT = 500;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const INTERRUPT = /^\[Request interrupted by user/;
const USER_REFUSAL = /^The user doesn't want to (?:proceed|take this action)/;
// The message can be cut at 200 characters, so only its start is matched.
const SYSTEM_DENIAL = /^Permission (?:to use |for this (?:action|command|tool use) was denied)/;

export const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function describeCall(name: string, input: Record<string, unknown>, cwd: string): Call {
	if (name === 'Read' || EDIT_TOOLS.has(name)) {
		const path = text(input.file_path) || text(input.notebook_path);
		const target = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
		return { kind: EDIT_TOOLS.has(name) ? 'edit' : 'tool', tool: name, target, node: `file:${target}` };
	}
	if (name === 'Bash') return { kind: 'tool', tool: name, target: clip(text(input.command), TEXT_LIMIT), node: 'tool:Bash' };
	if (name === 'Grep' || name === 'Glob') return { kind: 'tool', tool: name, target: clip(text(input.pattern), TEXT_LIMIT), node: `tool:${name}` };
	if (name === 'Skill') return { kind: 'tool', tool: name, target: text(input.skill), node: `skill:${text(input.skill)}` };
	if (name === 'Agent' || name === 'Task') {
		const type = text(input.subagent_type) || 'general-purpose';
		return { kind: 'subagent', tool: name, target: type, node: `sub:${type}` };
	}
	if (name.startsWith('mcp__')) {
		const [, server, ...tool] = name.split('__');
		const target = `${server} · ${tool.join('__')}`;
		return { kind: 'tool', tool: 'MCP', target, node: `mcp:${target}` };
	}
	return { kind: 'tool', tool: name, target: '', node: `tool:${name}` };
}

function firstLine(content: unknown) {
	const body = typeof content === 'string' ? content : Array.isArray(content) ? content.map((block) => text(block?.text)).join('\n') : '';
	const line = body.split('\n').find((candidate) => candidate.trim()) ?? '';
	return clip(line.trim(), TEXT_LIMIT);
}

function tokens(usage: Line): Tokens {
	const split = usage.cache_creation;
	return {
		fresh: usage.input_tokens ?? 0,
		cw5m: split ? (split.ephemeral_5m_input_tokens ?? 0) : (usage.cache_creation_input_tokens ?? 0),
		cw1h: split?.ephemeral_1h_input_tokens ?? 0,
		out: usage.output_tokens ?? 0,
		cr: usage.cache_read_input_tokens ?? 0
	};
}

// The characters of the text of a tool result.
const sizeOf = (content: unknown): number => (typeof content === 'string' ? content.length : Array.isArray(content) ? content.reduce((total: number, block) => total + text(block?.text).length, 0) : 0);

// Absent when the launch records no prompt: an agent other than Claude Code.
// The size of what a subagent gave back. When the result only points to a report (`handback`), the size is the one
// that the reader kept for the report, or unknown: the size of the note is not the size of the answer.
function answerChars(content: unknown, result: Line | undefined): number | undefined {
	if (typeof result?.handback !== 'string') return sizeOf(content);
	return count(result.handbackReportChars) || undefined;
}

function handoffOf(prompt: number, answer?: { chars: number | undefined; result: Line }): Handoff | undefined {
	if (!prompt) return undefined;
	if (!answer) return { promptChars: prompt };
	if (answer.result.isAsync === true) return { promptChars: prompt, async: true };
	const [durationMs, toolUses] = [count(answer.result.totalDurationMs), count(answer.result.totalToolUseCount)];
	return { promptChars: prompt, ...(answer.chars === undefined ? {} : { resultChars: answer.chars }), ...(durationMs ? { durationMs } : {}), ...(toolUses ? { toolUses } : {}) };
}

// A launch that fails becomes an error event. Its node still names the subagent.
const isLaunch = (call: Draft) => call.node?.startsWith('sub:') === true;

export function parseSession(entries: unknown[], subagents: Record<string, AgentMeta> = {}, knowledge?: Knowledge): ParsedSession | undefined {
	const all = entries.filter((entry): entry is Line => typeof entry === 'object' && entry !== null);
	const rows = all.filter((entry) => text(entry.timestamp)).sort((a, b) => a.timestamp.localeCompare(b.timestamp));

	const agents: ParsedSession['agents'] = [];
	const agentNumber = (id: string) => {
		if (!id) return 0;
		let index = agents.findIndex((agent) => agent.id === id);
		if (index === -1) {
			const description = subagents[id]?.description;
			index = agents.push({ id, name: subagents[id]?.agentType ?? 'subagent', ...(description ? { description } : {}) }) - 1;
		}
		return index + 1;
	};

	const drafts: Draft[] = [];
	const callById = new Map<string, Draft>();
	// The call that started each subagent, by agent id, from the result row of the call: the row names the subagent.
	const launchByResult = new Map<string, Draft>();
	// Per launch: the size of its prompt, and the first result row of the call.
	const promptChars = new Map<Draft, number>();
	const answers = new Map<Draft, { chars: number | undefined; result: Line }>();
	const llmByMessage = new Map<string, Draft>();
	let firstPrompt = '';
	let branch: string | undefined;

	for (const entry of rows) {
		const t: string = entry.timestamp;
		const agent = agentNumber(text(entry.agentId));
		branch ??= text(entry.gitBranch) || undefined;
		if (isUserPrompt(entry)) {
			firstPrompt ||= entry.message.content;
			drafts.push({ t, kind: 'prompt', agent: 0, msg: clip(entry.message.content.replace(/\s+/g, ' ').trim(), PROMPT_LIMIT) });
			continue;
		}
		const content = entry.message?.content;
		if (!Array.isArray(content)) continue;
		if (entry.type === 'assistant') {
			// One API response is written as several rows, one per content block. The last row holds the final token counts.
			const messageId = text(entry.message.id);
			const known = messageId ? llmByMessage.get(messageId) : undefined;
			if (known) {
				if (entry.message.usage) known.tok = tokens(entry.message.usage);
			} else if (entry.message.usage && entry.message.model !== '<synthetic>') {
				const draft: Draft = { t, kind: 'llm', agent, model: text(entry.message.model), tok: tokens(entry.message.usage), ...(typeof entry.message.reportedCostUsd === 'number' ? { cost: entry.message.reportedCostUsd } : {}) };
				if (messageId) llmByMessage.set(messageId, draft);
				drafts.push(draft);
			}
			for (const block of content) {
				if (block?.type !== 'tool_use') continue;
				const input = block.input ?? {};
				const mark = classify(text(block.name), input, knowledge);
				const draft: Draft = {
					t,
					agent,
					...describeCall(text(block.name), input, text(entry.cwd)),
					...(mark === 'brain' || mark === 'memory' ? { mark } : {})
				};
				drafts.push(draft);
				callById.set(text(block.id), draft);
				if (isLaunch(draft)) promptChars.set(draft, text(input.prompt).length);
			}
		} else if (entry.type === 'user') {
			if (!entry.isSidechain && content.some((block) => block?.type === 'text' && INTERRUPT.test(text(block.text)))) {
				drafts.push({ t, kind: 'interrupt', agent: 0 });
				continue;
			}
			const started = text(entry.toolUseResult?.agentId);
			for (const block of content) {
				if (block?.type !== 'tool_result') continue;
				// A call that continues a subagent names it too. Only the call that started it is a launch.
				const called = callById.get(text(block.tool_use_id));
				const launch = started && !launchByResult.has(started) ? called : undefined;
				if (launch && isLaunch(launch)) launchByResult.set(started, launch);
				if (called && isLaunch(called) && !answers.has(called)) answers.set(called, { chars: block.is_error ? undefined : answerChars(block.content, entry.toolUseResult), result: entry.toolUseResult ?? {} });
				if (!block.is_error) continue;
				const failed = callById.get(text(block.tool_use_id));
				if (!failed) continue;
				const msg = firstLine(block.content);
				// The platform failed, not the agent: the call keeps its kind and is not an error.
				if (OUTAGE.test(msg)) {
					failed.refusal = 'outage';
					failed.msg = msg;
					continue;
				}
				failed.kind = 'error';
				failed.msg = msg;
				const refusal = USER_REFUSAL.test(failed.msg) ? 'user' : SYSTEM_DENIAL.test(failed.msg) ? 'system' : undefined;
				if (refusal) failed.refusal = refusal;
			}
		}
	}
	if (drafts.length === 0) return undefined;
	for (const agent of agents) {
		// The meta file names the call. When it names no launch of the session, the result row does.
		const named = callById.get(subagents[agent.id]?.toolUseId ?? '');
		const call = named && isLaunch(named) ? named : launchByResult.get(agent.id);
		if (call) {
			agent.launch = drafts.indexOf(call);
			agent.parent = call.agent;
			const handoff = handoffOf(promptChars.get(call) ?? 0, answers.get(call));
			if (handoff) agent.handoff = handoff;
			continue;
		}
		const parentId = subagents[agent.id]?.parentId;
		const parent = parentId ? agents.findIndex((other) => other.id === parentId) + 1 : 0;
		// A parent with no row in the session is not an agent of the session.
		if (parentId !== undefined && (parentId === '' || parent > 0)) agent.parent = parent;
	}

	let ta = 0;
	let previous = Date.parse(drafts[0].t);
	const events = drafts.map((draft) => {
		const now = Date.parse(draft.t);
		const gap = (now - previous) / 1000;
		previous = now;
		ta += gap > IDLE_GAP_SECONDS ? COLLAPSED_GAP_SECONDS : gap;
		return { ...draft, ta };
	});

	const title =
		text(all.findLast((entry) => entry.type === 'custom-title')?.customTitle) ||
		text(all.findLast((entry) => entry.type === 'ai-title')?.aiTitle) ||
		firstPrompt.split('\n')[0] ||
		'Session sans titre';
	return { title: clip(title, TITLE_LIMIT), start: drafts[0].t, ...(branch ? { branch } : {}), agents, events };
}
