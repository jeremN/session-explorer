#!/usr/bin/env node
// Review grader for eval-runner, judged by Codex (another model family) in a read-only sandbox. Same prompt as
// review.mjs. Codex prints tokens and no cost, so costUsd is 0.
// In the agent image (agentContainer "codex"), the sandbox of Codex cannot start: it needs a user namespace, which a
// container with no capability does not give. There the container is the boundary: the clone is mounted read-only and
// the proxy lets the API of Codex through only.
// Env: EVAL_DIFF (set by eval-runner), CODEX_MODEL (optional), REVIEW_RULES, REVIEW_SECTIONS (as review.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { buildPrompt, fail, parseFindings, promptOptions, spawnError } from './review-prompt.mjs';

if (!process.env.EVAL_DIFF) fail('EVAL_DIFF is not set: eval-runner sets it when it runs a grader.');
const prompt = buildPrompt(readFileSync(process.env.EVAL_DIFF, 'utf8'), promptOptions(process.env));
const dir = mkdtempSync(join(tmpdir(), 'review-codex-'));
const last = join(dir, 'last.txt');
// The clone holds the agent's change, so it is untrusted. Codex gets a new CODEX_HOME with a link to the login: no user
// config, no MCP server, and no trusted project, so the config of the clone is not loaded. No web search, and the
// AGENTS.md of the clone are files to read, not instructions.
const home = join(dir, 'home');
mkdirSync(home);
const auth = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
if (existsSync(auth)) symlinkSync(auth, join(home, 'auth.json'));
const sandbox = process.env.EVAL_GRADER_CONTAINER === 'codex' ? 'danger-full-access' : 'read-only';
const args = ['exec', '--sandbox', sandbox, '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '--output-last-message', last];
if (process.env.CODEX_MODEL) args.push('-m', process.env.CODEX_MODEL);
args.push('-');
const result = spawnSync('codex', args, { env: { ...process.env, CODEX_HOME: home }, input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
let text = '';
try {
	text = readFileSync(last, 'utf8');
} catch {}
rmSync(dir, { recursive: true, force: true });
const error = spawnError(result, 'codex');
if (error) fail(error);
if (!text) fail('codex wrote no last message.');
const tokens = /tokens used\s*\n?\s*([\d,]+)/i.exec(result.stderr ?? '');
process.stderr.write(`codex tokens: ${tokens ? tokens[1] : 'unknown'}\n${text}\n`);
let findings;
try {
	findings = parseFindings(text);
} catch (parseError) {
	fail(parseError.message);
}
console.log(JSON.stringify({ findings, costUsd: 0 }));
