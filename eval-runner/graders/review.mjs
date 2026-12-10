#!/usr/bin/env node
// Review grader for eval-runner: one read-only `claude -p` pass over the applied diff, against the review rules of the
// repository. Prints the grader contract on stdout: {"findings": [...], "costUsd": n}, with "verdict": "unknown" and a
// "reason" when the model cannot judge. The answer goes to stderr, so eval-runner keeps it in the grade log.
// Env: EVAL_DIFF (set by eval-runner), REVIEW_MODEL (default opus), REVIEW_RULES (where the rules are, in words),
// REVIEW_SECTIONS (comma list of rule headings that each added or changed test is checked against).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { buildPrompt, fail, parseAnswer, promptOptions, spawnError } from './review-prompt.mjs';

if (!process.env.EVAL_DIFF) fail('EVAL_DIFF is not set: eval-runner sets it when it runs a grader.');
const prompt = buildPrompt(readFileSync(process.env.EVAL_DIFF, 'utf8'), promptOptions(process.env));
// The clone holds the agent's change, so it is untrusted: the settings, hooks and MCP servers of its project are never
// loaded, and the review gets no shell (`git diff --output` writes a file) and no network. The manual permission mode
// denies any other tool, whatever default mode the user settings set. The diff is in the prompt.
const args = ['-p', '--output-format', 'json', '--model', process.env.REVIEW_MODEL || 'opus', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--permission-mode', 'manual', '--allowedTools', 'Read Grep Glob', '--disallowedTools', 'Bash Edit Write NotebookEdit WebFetch WebSearch Agent Task Skill'];
const result = spawnSync('claude', args, { input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const error = spawnError(result, 'claude');
if (error) fail(error);
let out;
try {
	out = JSON.parse(result.stdout);
} catch {
	fail(`claude printed no JSON: ${result.stdout.slice(-300)}`);
}
const text = String(out.result ?? '');
process.stderr.write(`turns: ${out.num_turns}\n${text}\n`);
let answer;
try {
	answer = parseAnswer(text);
} catch (parseError) {
	fail(parseError.message);
}
console.log(JSON.stringify({ ...answer, costUsd: out.total_cost_usd ?? 0 }));
