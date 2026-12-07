#!/usr/bin/env node
// A fake `claude` for the tests. It makes the files a real run would make and prints a CLI result.
// FAKE_CLAUDE_MODE: "sleep" waits 30 s (timeout test), "budget" reports a budget stop, "notranscript" writes no transcript. FAKE_CLAUDE_COST sets the cost.
// In a container (no EVAL_RUNNER_PROJECTS_DIR), the transcript goes to $HOME/.claude/projects/-work, as Claude Code does.
// FAKE_CLAUDE_LEAK: the agent writes CLAUDE_CODE_OAUTH_TOKEN in a file of the clone, in its transcript and on stdout.
// FAKE_CLAUDE_LINK: in a container, the transcript is a link to this path (a file of the host).
// FAKE_CLAUDE_SUBAGENTS_LINK: in a container, the session folder is a link to this path (a folder of the host).
// FAKE_CLAUDE_RECORD: a file where it writes its HOME files, its token (present or not) and its network variables.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
	console.log('fake-claude 0.0.0');
	process.exit(0);
}
const sessionId = args[args.indexOf('--session-id') + 1];
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;

appendFileSync('agent-output.txt', `agent was here: ${prompt.trim()}\n`);
// The argv goes to a file next to the clone, so a test can read what the runner passed.
// It also records what an agent could find: the git dirs next to the paths of its argv, and the runner git dirs in TMPDIR.
if (process.env.FAKE_CLAUDE_ARGV) {
	const isGitDir = (path) => existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects'));
	const near = [];
	for (const arg of args.filter((value) => value.startsWith('/'))) {
		const folder = dirname(arg);
		if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
		for (const name of readdirSync(folder)) if (isGitDir(join(folder, name))) near.push(join(folder, name));
	}
	const tmp = process.env.TMPDIR ?? '/tmp';
	const runnerGitDirs = readdirSync(tmp).filter((name) => name.startsWith('eval-runner-git-')).map((name) => join(tmp, name));
	const generated = args.filter((value) => value.startsWith('/') && existsSync(value) && statSync(value).isFile()).map((path) => readFileSync(path, 'utf8'));
	writeFileSync(
		process.env.FAKE_CLAUDE_ARGV,
		JSON.stringify({ args, cwd: process.cwd(), env: { GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0 }, fullEnv: process.env, near, runnerGitDirs, generated })
	);
}
const mode = process.env.FAKE_CLAUDE_MODE;
// FAKE_CLAUDE_BINARY: the agent adds a binary file and a Latin-1 file, and changes logo.bin when the repo has one.
if (process.env.FAKE_CLAUDE_BINARY) {
	writeFileSync('added.bin', Buffer.from([0, 1, 2, 255]));
	writeFileSync('latin1.txt', Buffer.from([0xe9, 0x0a]));
	if (existsSync('logo.bin')) writeFileSync('logo.bin', Buffer.from([0, 9, 9, 254]));
}
// FAKE_CLAUDE_HOOK_COSTS: comma-separated costs a hook appends to EVAL_COST_LOG, one JSON line each; "bad" writes a line that is no cost.
if (process.env.FAKE_CLAUDE_HOOK_COSTS && process.env.EVAL_COST_LOG) {
	const { appendFileSync } = await import('node:fs');
	for (const value of process.env.FAKE_CLAUDE_HOOK_COSTS.split(',')) appendFileSync(process.env.EVAL_COST_LOG, value === 'bad' ? 'not json\n' : `${JSON.stringify({ costUsd: Number(value), source: 'hook' })}\n`);
}
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (process.env.FAKE_CLAUDE_RECORD) {
	writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ args, home: process.env.HOME, homeFiles: readdirSync(process.env.HOME).sort(), token: token ? 'set' : 'unset', nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, autoupdater: process.env.DISABLE_AUTOUPDATER, proxy: process.env.HTTPS_PROXY }));
}
const leak = Boolean(process.env.FAKE_CLAUDE_LEAK && token);
if (leak) writeFileSync('leaked.txt', `token=${token}\n`);
if (mode !== 'notranscript') {
	const projects = process.env.EVAL_RUNNER_PROJECTS_DIR ? join(process.env.EVAL_RUNNER_PROJECTS_DIR, 'fake') : join(process.env.HOME, '.claude', 'projects', '-work');
	mkdirSync(projects, { recursive: true });
	if (process.env.FAKE_CLAUDE_LINK && !process.env.EVAL_RUNNER_PROJECTS_DIR) symlinkSync(process.env.FAKE_CLAUDE_LINK, join(projects, `${sessionId}.jsonl`));
	else copyFileSync(join(import.meta.dirname, 'transcript.jsonl'), join(projects, `${sessionId}.jsonl`));
	if (process.env.FAKE_CLAUDE_SUBAGENTS_LINK && !process.env.EVAL_RUNNER_PROJECTS_DIR) symlinkSync(process.env.FAKE_CLAUDE_SUBAGENTS_LINK, join(projects, sessionId));
	if (leak) appendFileSync(join(projects, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'system', note: `found ${token}` })}\n`);
}
if (mode === 'sleep') await new Promise((resolve) => setTimeout(resolve, 30_000));
const cost = Number(process.env.FAKE_CLAUDE_COST ?? 0.6);
if (mode === 'budget') {
	console.log(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: cost, session_id: sessionId }));
	process.exit(1);
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: leak ? `done ${token}` : 'done', total_cost_usd: cost, session_id: sessionId }));
