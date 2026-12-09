#!/usr/bin/env node
// A fake review grader for the calibration tests: it prints the findings that answers.json (in EVAL_SPEC_DIR) gives for
// the sha-256 of the diff, and none for a diff it does not know. No model call.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const diff = readFileSync(process.env.EVAL_DIFF, 'utf8');
const key = createHash('sha256').update(diff).digest('hex');
const file = join(process.env.EVAL_SPEC_DIR, 'answers.json');
const answers = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
console.log(JSON.stringify({ findings: answers[key] ?? [], costUsd: 0.01 }));
