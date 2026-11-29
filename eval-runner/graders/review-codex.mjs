#!/usr/bin/env node
// Review grader for eval-runner, judged by Codex (another model family) in a read-only sandbox. Same prompt as
// review.mjs. Codex prints tokens and no cost, so costUsd is 0.
// Env: EVAL_DIFF (set by eval-runner), CODEX_MODEL (optional), REVIEW_RULES, REVIEW_SECTIONS (as review.mjs).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPrompt, fail, parseFindings, promptOptions, spawnError } from './review-prompt.mjs';

if (!process.env.EVAL_DIFF) fail('EVAL_DIFF is not set: eval-runner sets it when it runs a grader.');
const prompt = buildPrompt(readFileSync(process.env.EVAL_DIFF, 'utf8'), promptOptions(process.env));
const dir = mkdtempSync(join(tmpdir(), 'review-codex-'));
const last = join(dir, 'last.txt');
const args = ['exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check', '--output-last-message', last];
if (process.env.CODEX_MODEL) args.push('-m', process.env.CODEX_MODEL);
args.push('-');
const result = spawnSync('codex', args, { input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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
