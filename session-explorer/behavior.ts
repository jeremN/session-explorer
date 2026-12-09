// Behavior of one session: the sequence of its tool calls as steps, and the counts derived from it.
// The rows of a session and of its subagents count together. A transcript can hold the same tool_use block twice
// (streaming): a call counts once, by its id.
import { isAbsolute, relative } from 'node:path';

import { OUTAGE, TEST_FAILURE, commandClasses, resultText, verifyCommands } from '../context-tracer/tracer.ts';
import type { CommandClass, Knowledge } from '../context-tracer/tracer.ts';
import { text } from '../core/guards.ts';
import type { Line } from '../core/guards.ts';

export type StepClass = CommandClass | 'test-failed';
// The band of a step shows its first class in this order.
export const STEP_ORDER: readonly StepClass[] = ['test-failed', 'test', 'types', 'lint', 'build', 'edit', 'install', 'git', 'explore', 'other'];
// `command`: the text of a shell command, for the `commands` rule of the expectations. It stays in memory: a saved
// run keeps the primary class of each step only.
export type Step = { tool: string; primary: StepClass; classes: StepClass[]; command?: string };
// See the README, "Behavior metrics", for the definition of each count. lintOnlyAtEnd is absent when no step lints,
// redAfterGreen when no step tests.
export type BehaviorMetrics = {
	toolCalls: number;
	explore: number;
	edits: number;
	testRuns: number;
	testFailures: number;
	redGreenCycles: number;
	typeChecks: number;
	lintRuns: number;
	lintOnlyAtEnd?: 0 | 1;
	redAfterGreen?: 0 | 1;
	rereads: number;
	reruns: number;
	toolErrors: number;
	firstContextTokens: number;
};

const EXPLORE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

type Use = { id: string; name: string; input: Line };
type Result = { error: boolean; output: string };

function classesOf(use: Use, result: Result | undefined, knowledge?: Knowledge): StepClass[] {
	if (EXPLORE_TOOLS.has(use.name)) return ['explore'];
	if (EDIT_TOOLS.has(use.name)) return ['edit'];
	if (use.name !== 'Bash') return ['other'];
	const classes: StepClass[] = commandClasses(text(use.input.command), knowledge);
	if (classes.includes('test') && result && (result.error || TEST_FAILURE.test(result.output))) classes.push('test-failed');
	return classes;
}

// The files that the edit tools changed, relative to the first directory of the session when they are inside it. A
// failed edit changed nothing. `complete`: false when a shell command edited or installed, since the command names no
// file that this parser trusts. A script that writes a file (python, node -e) is not seen.
export type Edited = { files: string[]; complete: boolean };
const pathIn = (path: string, cwd: string) => {
	if (!cwd || !isAbsolute(path)) return path;
	const inside = relative(cwd, path);
	return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path;
};

// `knowledge`: the command patterns of the config file (context-tracer/tracer.ts knowledgeOf).
export function behaviorOf(entries: unknown[], knowledge?: Knowledge): { steps: Step[]; metrics: BehaviorMetrics; edited: Edited } {
	const rows = (entries as Array<Line>)
		.filter((entry) => typeof entry === 'object' && entry !== null && text(entry.timestamp))
		.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
	const cwd = text(rows.find((row) => text(row.cwd))?.cwd);
	const uses = new Map<string, Use>();
	const results = new Map<string, Result>();
	const usage = new Map<string, Record<string, number>>();
	let firstRequest: string | undefined;
	for (const row of rows) {
		const content = row.message?.content;
		if (row.type === 'assistant') {
			// One API response is written as several rows. The last row holds the final token counts.
			const messageId = text(row.message?.id);
			if (row.message?.usage && row.message.model !== '<synthetic>' && !row.isSidechain && messageId) {
				firstRequest ??= messageId;
				usage.set(messageId, row.message.usage);
			}
			for (const block of Array.isArray(content) ? content : []) {
				if (block?.type !== 'tool_use') continue;
				const id = text(block.id) || `row-${uses.size}`;
				if (!uses.has(id)) uses.set(id, { id, name: text(block.name), input: block.input ?? {} });
			}
		} else if (row.type === 'user' && Array.isArray(content)) {
			for (const block of content) {
				if (block?.type !== 'tool_result' || results.has(text(block.tool_use_id))) continue;
				results.set(text(block.tool_use_id), { error: block.is_error === true, output: resultText(block.content) });
			}
		}
	}

	const steps: Step[] = [];
	let toolErrors = 0;
	let rereads = 0;
	let reruns = 0;
	let redGreenCycles = 0;
	let red = false;
	// A test passed, then a later test failed, and the last test failed: the session ends red after a green.
	let green = false;
	let redAfterGreenSeen = false;
	let lastTestRed = false;
	let lastEdit = -1;
	const lints: number[] = [];
	const edited = new Set<string>();
	let complete = true;
	const read = new Set<string>();
	const checked = new Set<string>();
	for (const use of uses.values()) {
		const result = results.get(use.id);
		// The classifier outage blocked the call: it never ran.
		if (result?.error && OUTAGE.test(result.output)) continue;
		const classes = classesOf(use, result, knowledge);
		const index = steps.push({ tool: use.name, primary: STEP_ORDER.find((name) => classes.includes(name)) ?? 'other', classes, ...(use.name === 'Bash' ? { command: text(use.input.command) } : {}) }) - 1;
		if (result?.error) toolErrors++;
		if (use.name === 'Read') {
			const path = text(use.input.file_path);
			if (read.has(path)) rereads++;
			read.add(path);
		}
		// A rerun runs only checks that ran since the last edit. A pipe filter or a redirection does not make a new check.
		const checks = use.name === 'Bash' ? verifyCommands(text(use.input.command), knowledge) : [];
		if (checks.length && checks.every((check) => checked.has(check))) reruns++;
		for (const check of checks) checked.add(check);
		if (classes.includes('test')) {
			lastTestRed = classes.includes('test-failed');
			if (!lastTestRed) green = true;
			else if (green) redAfterGreenSeen = true;
			if (classes.includes('test-failed')) red = true;
			else if (red) {
				redGreenCycles++;
				red = false;
			}
		}
		if (classes.includes('lint')) lints.push(index);
		if (classes.includes('install')) complete = false;
		if (classes.includes('edit')) {
			lastEdit = index;
			checked.clear();
			// A shell edit names no file that this parser trusts: every file counts as changed.
			const path = text(use.input.file_path) || text(use.input.notebook_path);
			if (EDIT_TOOLS.has(use.name)) read.delete(path);
			else read.clear();
			if (!EDIT_TOOLS.has(use.name)) complete = false;
			else if (path && !result?.error) edited.add(pathIn(path, cwd));
		}
	}

	const count = (name: StepClass) => steps.filter((step) => step.classes.includes(name)).length;
	const first = firstRequest === undefined ? undefined : usage.get(firstRequest);
	const metrics: BehaviorMetrics = {
		toolCalls: steps.length,
		explore: count('explore'),
		edits: count('edit'),
		testRuns: count('test'),
		testFailures: count('test-failed'),
		redGreenCycles,
		typeChecks: count('types'),
		lintRuns: count('lint'),
		...(lints.length ? { lintOnlyAtEnd: lints.every((index) => index >= lastEdit) ? (1 as const) : (0 as const) } : {}),
		...(count('test') ? { redAfterGreen: redAfterGreenSeen && lastTestRed ? (1 as const) : (0 as const) } : {}),
		rereads,
		reruns,
		toolErrors,
		firstContextTokens: first ? (first.input_tokens ?? 0) + (first.cache_creation_input_tokens ?? 0) + (first.cache_read_input_tokens ?? 0) : 0
	};
	return { steps, metrics, edited: { files: [...edited], complete } };
}

// A skill that never loads cannot help. The Skill tool calls of the session and of its subagents, per skill.
export function skillLoads(entries: unknown[]) {
	const skills: Record<string, number> = {};
	for (const entry of entries as Array<Line>) {
		if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
		for (const block of entry.message.content) {
			if (block?.type !== 'tool_use' || block.name !== 'Skill') continue;
			const name = typeof block.input?.skill === 'string' && block.input.skill ? block.input.skill : 'unknown';
			skills[name] = (skills[name] ?? 0) + 1;
		}
	}
	return { skillLoads: Object.values(skills).reduce((total, count) => total + count, 0), skills };
}
