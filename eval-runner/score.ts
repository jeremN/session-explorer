// Scores the transcript of one run with the session-explorer pipeline. No metric is computed here.
import { join } from 'node:path';

import { knowledgeOf, traceTasks } from '../context-tracer/tracer.ts';
import { listJsonl, readAgentMeta, readLines } from '../readers/claude.ts';
import type { AgentMeta } from '../readers/reader.ts';
import type { TaskSpan } from '../context-tracer/tracer.ts';
import { mergeCommands, readConfig } from '../core/config.ts';
import type { CommandPatterns } from '../core/config.ts';
import { behaviorOf, skillLoads } from '../session-explorer/behavior.ts';
import type { Step } from '../session-explorer/behavior.ts';
import { priceEvents, summarizeSession } from '../session-explorer/build.ts';
import { createdMrs, mrMentions } from '../session-explorer/mr.ts';
import { parseSession } from '../session-explorer/parse.ts';
import { findWaste } from '../session-explorer/waste.ts';
import type { Trajectory } from './expectations.ts';
import type { RunMetrics } from './stats.ts';

// The patterns of the user config, with the command patterns of the spec added to its own. Each call reads the file again.
function knowledgeFor(commands?: CommandPatterns) {
	const config = readConfig();
	return knowledgeOf(commands ? { ...config, commands: mergeCommands(config.commands, commands) } : config);
}

// A cost of a run, rounded to four decimals as the cost that the agent prints (run.ts cliCostUsd). The session index
// rounds to cents, which gives 0 for a cheap run.
const dollars = (value: number) => Math.round(value * 10_000) / 10_000;

// `commands`: the command patterns of the spec (spec.commands).
export function scoreRun(entries: unknown[], subagentMeta: Record<string, AgentMeta>, sessionId: string, commands?: CommandPatterns) {
	const knowledge = knowledgeFor(commands);
	const parsed = parseSession(entries, subagentMeta, knowledge);
	if (!parsed) return undefined;
	parsed.events = priceEvents(parsed.events);
	const { tasks } = traceTasks(entries, knowledge);
	const behavior = behaviorOf(entries, knowledge);
	const summary = summarizeSession(sessionId, 'eval', parsed, tasks, behavior.metrics);
	const waste = findWaste(parsed.events, parsed.agents);
	const mrs = createdMrs([{ session: sessionId, mentions: mrMentions(entries) }])[sessionId] ?? [];
	const metrics: RunMetrics = {
		cost: dollars(parsed.events.reduce((total, event) => total + (event.cost ?? 0), 0)),
		billedTokens: summary.billedTokens,
		cacheReadShare: summary.cacheReadShare,
		errors: summary.errors,
		denials: summary.denials,
		outages: summary.outages,
		verified: summary.tasks.verified,
		failed: summary.tasks.failed,
		loops: waste.loops.length,
		retries: waste.retries.length,
		subagentCost: dollars(waste.subagents.reduce((total, run) => total + run.cost, 0)),
		...skillLoads(entries),
		...behavior.metrics
	};
	return {
		metrics,
		steps: behavior.steps.map((step) => step.primary),
		trajectory: trajectoryOf(behavior.steps, entries, tasks),
		summary,
		mrs,
		session: { id: sessionId, title: parsed.title, agents: parsed.agents, events: parsed.events, tasks }
	};
}

// What the expectations read besides the metrics: all the classes of each step, the skill loads, and the tracer verdict
// of each task (a task of the tracer is a task that edited).
const trajectoryOf = (steps: Step[], entries: unknown[], tasks: TaskSpan[]): Trajectory => ({ steps, skills: skillLoads(entries).skills, brain: tasks.map((task) => task.brain) });

export { skillLoads };

const readRun = (transcript: string) => {
	const subagentFiles = listJsonl(join(transcript.slice(0, -'.jsonl'.length), 'subagents'));
	return { subagentFiles, entries: [transcript, ...subagentFiles].flatMap(readLines) };
};

// Reads the transcript of a run and its subagent files, then scores them.
export function scoreFiles(transcript: string, sessionId: string, commands?: CommandPatterns) {
	const { subagentFiles, entries } = readRun(transcript);
	return scoreRun(entries, readAgentMeta(subagentFiles), sessionId, commands);
}

// Only the behavior counts, the steps and the trajectory of a saved run, for a run of an older eval or a run from the cache.
// The other metrics keep their values: a new price table or a new check rule must not change an old result.
export function behaviorFiles(transcript: string, commands?: CommandPatterns) {
	const knowledge = knowledgeFor(commands);
	const { entries } = readRun(transcript);
	const { metrics, steps } = behaviorOf(entries, knowledge);
	return { metrics, steps: steps.map((step) => step.primary), trajectory: trajectoryOf(steps, entries, traceTasks(entries, knowledge).tasks) };
}
