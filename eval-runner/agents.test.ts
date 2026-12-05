import assert from 'node:assert/strict';
import { chmodSync, linkSync, lstatSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { codexHome, codexInvocation, codexOutcome, grokHome, grokInvocation, grokLoginBack, grokOutcome, opencodeInvocation, opencodeMajor, opencodeOutcome } from './agents.ts';
import { unwrapShell } from '../readers/codex.ts';
import { scoreRun } from './score.ts';

const root = mkdtempSync(join(tmpdir(), 'eval-agents-'));
after(() => rmSync(root, { recursive: true, force: true }));

const lines = (events: unknown[]) => events.map((event) => JSON.stringify(event)).join('\n');
const START = Date.parse('2026-11-17T10:00:00Z');

test('unwrapShell gives the command inside `zsh -lc`, with its quotes restored', () => {
	assert.equal(unwrapShell("/bin/zsh -lc 'node --test'"), 'node --test');
	assert.equal(unwrapShell(`/bin/zsh -lc "rg -g 'AGENTS.md' --files"`), "rg -g 'AGENTS.md' --files");
	assert.equal(unwrapShell("/bin/bash -lc 'echo '\\''hi'\\'''"), "echo 'hi'");
	assert.equal(unwrapShell('npm test'), 'npm test');
});

test('codexHome holds the login and nothing else, in a private folder', () => {
	const source = join(root, 'codex-source');
	mkdirSync(source);
	writeFileSync(join(source, 'auth.json'), '{}');
	writeFileSync(join(source, 'config.toml'), 'model = "x"');
	writeFileSync(join(source, 'AGENTS.md'), 'Read ~/.claude/skills.');
	const home = codexHome(source);
	try {
		assert.deepEqual(readdirSync(home), ['auth.json']);
		assert.equal(statSync(home).mode & 0o777, 0o700);
	} finally {
		// The folder is in the system temp folder, outside `root`.
		rmSync(home, { recursive: true, force: true });
	}
});

test('the codex and opencode argv: sandbox, no user config, the model, and the prompt', () => {
	const codex = codexInvocation({ name: 'a', agent: 'codex', model: 'gpt-x' }, '/h', 'Fix it.');
	assert.deepEqual(codex.args, ['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '--model', 'gpt-x', '-']);
	assert.equal(codex.input, 'Fix it.');
	assert.equal(codex.env.CODEX_HOME, '/h');
	assert.equal(codex.env.GIT_CONFIG_VALUE_0, 'never');
	const opencode = opencodeInvocation({ name: 'b', agent: 'opencode', sandbox: false }, '/x', '--danger', '/clone');
	// The prompt comes after `--`, so a prompt that starts with a dash is never an option.
	// opencode works in $PWD unless --dir names the folder.
	assert.deepEqual(opencode.args, ['run', '--format', 'json', '--auto', '--pure', '--dir', '/clone', '--', '--danger']);
	assert.deepEqual([opencode.env.XDG_CONFIG_HOME, opencode.env.OPENCODE_DISABLE_CLAUDE_CODE], ['/x', '1']);
	assert.equal(opencode.env.OPENCODE_CONFIG_CONTENT, undefined);
	// opencode 2 refuses --pure and --dir: it works in its cwd, on a private server.
	const v2 = opencodeInvocation({ name: 'b', agent: 'opencode', sandbox: false, model: 'm/x' }, '/x', 'Fix it.', '/clone', 'opencode v2.3.2');
	assert.deepEqual(v2.args, ['--standalone', 'run', '--format', 'json', '--auto', '--model', 'm/x', '--', 'Fix it.']);
	// A run cannot answer the form that opencode 2 opens before a web search.
	assert.deepEqual(JSON.parse(v2.env.OPENCODE_CONFIG_CONTENT!), { permission: { websearch: 'deny' } });
	assert.deepEqual(opencodeInvocation({ name: 'b', agent: 'opencode', sandbox: false }, '/x', 'p', '/clone', '1.19.6').args.slice(4, 7), ['--pure', '--dir', '/clone']);
	assert.deepEqual([opencodeMajor('opencode v2.3.2'), opencodeMajor('1.19.6'), opencodeMajor('unknown'), opencodeMajor(undefined)], [2, 1, 1, 1]);
});

const codexEvents = [
	{ type: 'thread.started', thread_id: 't' },
	{ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: '/c/hello.js', kind: 'add' }, { path: '/c/a.js', kind: 'update' }], status: 'completed' } },
	{ type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: "/bin/zsh -lc 'node --test'", aggregated_output: 'not ok', exit_code: 1, status: 'failed' } },
	{ type: 'item.completed', item: { id: 'i3', type: 'command_execution', command: "/bin/zsh -lc 'node --test'", aggregated_output: 'ok', exit_code: 0, status: 'completed' } },
	{ type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Done.' } },
	{ type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 800_000, output_tokens: 10_000, reasoning_output_tokens: 2_000 } }
];

test('codexOutcome: the events become a transcript the pipeline scores, priced by the config', () => {
	const outcome = codexOutcome(lines(codexEvents), { model: 'gpt-x', prompt: 'Fix it.', start: START, price: { input: 1, output: 10, cacheRead: 0.1 } });
	assert.equal(outcome.isError, false);
	// 200k fresh at 1 $, 800k read at 0.1 $, 10k out at 10 $: 0.2 + 0.08 + 0.1.
	assert.equal(Math.round(outcome.costUsd! * 1000) / 1000, 0.38);
	const scored = scoreRun(outcome.entries!, {}, 's1')!;
	assert.equal(scored.metrics.errors, 1);
	assert.equal(scored.metrics.verified, 1);
	// Billed tokens leave out the cache reads: 200k fresh and 10k out.
	assert.equal(scored.metrics.billedTokens, 210_000);
	assert.equal(scored.metrics.cacheReadShare, 0.8);
});

test('codexOutcome: no price gives no cost and a note; a failed turn or a missing end is an error', () => {
	const unpriced = codexOutcome(lines(codexEvents), { model: 'gpt-x', prompt: 'x', start: START });
	assert.equal(unpriced.costUsd, null);
	assert.match(unpriced.note!, /no price for model gpt-x/);
	assert.equal(unpriced.isError, false);
	const failed = codexOutcome(lines([...codexEvents.slice(0, 2), { type: 'turn.failed', error: { message: 'quota' } }]), { prompt: 'x', start: START });
	assert.deepEqual([failed.isError, failed.note], [true, 'quota']);
	const cut = codexOutcome(lines(codexEvents.slice(0, 3)) + '\n{"type":"item.comp', { prompt: 'x', start: START });
	assert.equal(cut.isError, true);
	assert.match(cut.note!, /no turn.completed/);
});

const opencodeEvents = [
	{ type: 'tool_use', timestamp: START + 1000, part: { id: 'p1', tool: 'write', callID: 'c1', state: { status: 'completed', input: { filePath: '/c/a.js' }, output: '' } } },
	{ type: 'tool_use', timestamp: START + 2000, part: { id: 'p2', tool: 'bash', callID: 'c2', state: { status: 'completed', input: { command: 'npm test' }, output: 'fail', metadata: { exit: 1 } } } },
	{ type: 'tool_use', timestamp: START + 3000, part: { id: 'p3', tool: 'bash', callID: 'c3', state: { status: 'completed', input: { command: 'npm test' }, output: 'ok', metadata: { exit: 0 } } } },
	{ type: 'step_finish', timestamp: START + 4000, part: { id: 'p4', reason: 'tool-calls', tokens: { input: 1000, output: 50, reasoning: 10, cache: { read: 500, write: 0 } }, cost: 0.0021 } },
	{ type: 'step_finish', timestamp: START + 5000, part: { id: 'p5', reason: 'stop', tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 1500, write: 0 } }, cost: 0.0004 } }
];

test('opencodeOutcome: the cost is the sum of the steps, and a shell exit code other than 0 is an error', () => {
	const outcome = opencodeOutcome(lines(opencodeEvents), { prompt: 'Fix it.', start: START });
	assert.equal(outcome.isError, false);
	assert.equal(Math.round(outcome.costUsd! * 10_000) / 10_000, 0.0025);
	const scored = scoreRun(outcome.entries!, {}, 's2')!;
	assert.equal(scored.metrics.errors, 1);
	assert.equal(scored.metrics.verified, 1);
	// Fresh input and output, reasoning included. The cache reads are not billed tokens.
	assert.equal(scored.metrics.billedTokens, 1000 + 60 + 100 + 5);
});

test('opencodeOutcome: opencode 2 names the file `path`, and a cost of 0 for billed tokens is an unknown cost', () => {
	const v2 = opencodeEvents.map((event) => (event.type === 'step_finish' ? { ...event, part: { ...event.part, cost: 0 } } : event));
	v2.splice(1, 0, { type: 'tool_use', timestamp: START + 500, part: { id: 'p9', callID: 'c9', tool: 'write', state: { status: 'completed', input: { path: '/clone/b.txt', content: 'ok' }, output: '' } } } as (typeof opencodeEvents)[number]);
	const outcome = opencodeOutcome(lines(v2), { prompt: 'x', start: START });
	assert.equal(outcome.costUsd, null);
	assert.match(outcome.note ?? '', /cost of 0 for billed tokens/);
	assert.equal(outcome.isError, false);
	const write = outcome.entries.flatMap((row) => ((row as { message?: { content?: unknown[] } }).message?.content ?? []) as { name?: string; input?: { file_path?: string } }[]).filter((part) => part.name === 'Write');
	assert.ok(write.some((part) => part.input?.file_path === '/clone/b.txt'));
});

test('opencodeOutcome: an error event, or no step with reason stop, is an error', () => {
	const failed = opencodeOutcome(lines([...opencodeEvents, { type: 'error', error: { name: 'APIError', data: { message: 'rate limited' } } }]), { prompt: 'x', start: START });
	assert.deepEqual([failed.isError, failed.note], [true, 'rate limited']);
	const cut = opencodeOutcome(lines(opencodeEvents.slice(0, 4)), { prompt: 'x', start: START });
	assert.equal(cut.isError, true);
});

test('codex gets its effort as a quoted TOML value', () => {
	const { args } = codexInvocation({ name: 'a', agent: 'codex', model: 'gpt-x', effort: 'high' }, '/h', 'Fix it.');
	assert.deepEqual(args.slice(-3), ['-c', 'model_reasoning_effort="high"', '-']);
});


test('grokHome is a new HOME with a Grok home that holds the login, the built-in skills and the MCP policy, with no link', () => {
	const source = join(root, 'grok-source');
	mkdirSync(join(source, 'bundled', 'skills'), { recursive: true });
	writeFileSync(join(source, 'auth.json'), '{}');
	writeFileSync(join(source, 'config.toml'), 'model = "x"');
	mkdirSync(join(source, 'hooks'));
	mkdirSync(join(source, 'memory-v2'));
	const home = grokHome(source);
	assert.equal(realpathSync(home), home);
	assert.deepEqual(readdirSync(home), ['.grok']);
	assert.deepEqual(readdirSync(join(home, '.grok')).sort(), ['auth.json', 'bundled', 'requirements.toml']);
	assert.equal(readFileSync(join(home, '.grok', 'requirements.toml'), 'utf8'), 'allow_managed_mcp_servers_only = true\n');
	assert.equal(statSync(home).mode & 0o777, 0o700);
	assert.equal(lstatSync(join(home, '.grok')).isSymbolicLink(), false);
	rmSync(home, { recursive: true });
});

test('grokLoginBack: a refreshed login goes back to the user, unless the user login changed or nothing changed', () => {
	const source = join(root, 'grok-back');
	mkdirSync(source);
	const auth = join(source, 'auth.json');
	const login = (key: string, extra: object = {}) => JSON.stringify({ 'https://auth.example::a': { key, refresh_token: `r-${key}`, expires_at: key, user_id: 'u1', ...extra } });
	const start = (value: string) => {
		writeFileSync(auth, value);
		chmodSync(auth, 0o600);
		return grokHome(source);
	};
	let home = start(login('old'));
	assert.equal(grokLoginBack(home), 'same');
	assert.equal(readFileSync(auth, 'utf8'), login('old'));
	rmSync(home, { recursive: true });

	home = start(login('old'));
	writeFileSync(join(home, '.grok', 'auth.json'), login('new'));
	assert.equal(grokLoginBack(home), 'back');
	assert.equal(readFileSync(auth, 'utf8'), login('new'));
	assert.equal(statSync(auth).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(source), ['auth.json']);
	// Once per home.
	assert.equal(grokLoginBack(home), undefined);
	rmSync(home, { recursive: true });

	home = start(login('old'));
	writeFileSync(join(home, '.grok', 'auth.json'), login('new'));
	writeFileSync(auth, login('other'));
	assert.equal(grokLoginBack(home), 'changed');
	assert.equal(readFileSync(auth, 'utf8'), login('other'));
	rmSync(home, { recursive: true });

	rmSync(auth);
	home = grokHome(source);
	assert.equal(grokLoginBack(home), undefined);
	rmSync(home, { recursive: true });
});

test('grokLoginBack: a copy that the agent could have forged stays out', () => {
	const source = join(root, 'grok-forged');
	mkdirSync(source);
	const auth = join(source, 'auth.json');
	const login = (key: string, extra: object = {}) => JSON.stringify({ 'https://auth.example::a': { key, refresh_token: `r-${key}`, expires_at: key, user_id: 'u1', ...extra } });
	const secret = join(root, 'grok-secret.txt');
	writeFileSync(secret, 'not a login');
	const forged: [string, (copy: string) => void][] = [
		['another account', (copy) => writeFileSync(copy, login('new', { user_id: 'u2' }))],
		['another account key', (copy) => writeFileSync(copy, JSON.stringify({ 'https://auth.example::b': JSON.parse(login('new'))['https://auth.example::a'] }))],
		['a new field', (copy) => writeFileSync(copy, login('new', { extra: 1 }))],
		['no JSON', (copy) => writeFileSync(copy, 'x')],
		['too big', (copy) => writeFileSync(copy, ' '.repeat(65 * 1024) + login('new'))],
		['a link', (copy) => {
			rmSync(copy);
			symlinkSync(secret, copy);
		}],
		['a hard link', (copy) => {
			rmSync(copy);
			linkSync(secret, copy);
		}]
	];
	for (const [name, forge] of forged) {
		writeFileSync(auth, login('old'));
		const home = grokHome(source);
		forge(join(home, '.grok', 'auth.json'));
		assert.equal(grokLoginBack(home), 'refused', name);
		assert.equal(readFileSync(auth, 'utf8'), login('old'), name);
		rmSync(home, { recursive: true });
	}
	assert.equal(readFileSync(secret, 'utf8'), 'not a login');
});

test('the grok argv: prompt file, stream, clone, sandbox, session id, model, effort, and a home with no user config', () => {
	const invocation = grokInvocation({ name: 'g', agent: 'grok', model: 'grok-x', effort: 'high' }, '/h', '-starts with a dash', '/clone', 'sid');
	assert.deepEqual(invocation.args, ['--prompt-file', '/h/prompt.md', '--output-format', 'streaming-json', '--cwd', '/clone', '--always-approve', '--sandbox', 'workspace', '--no-auto-update', '-s', 'sid', '--model', 'grok-x', '--effort', 'high']);
	assert.deepEqual(invocation.files, [{ path: '/h/prompt.md', content: '-starts with a dash' }]);
	assert.equal(invocation.input, '');
	assert.equal(invocation.env.HOME, '/h');
	assert.equal(invocation.env.GROK_HOME, '/h/.grok');
	assert.equal(invocation.env.GROK_FOLDER_TRUST, '0');
});

function grokSession(name: string, stop = 'end_turn', end: Record<string, unknown> = {}) {
	const home = join(root, name);
	const folder = join(home, '.grok', 'sessions', encodeURIComponent('/clone'), 'sid');
	mkdirSync(folder, { recursive: true });
	const row = (ms: number, update: object) => ({ method: 'session/update', params: { sessionId: 'sid', _meta: { agentTimestampMs: START + ms }, update }, timestamp: 0 });
	const usage = { inputTokens: 1000, cachedReadTokens: 800, cacheCreationTokens: 0, outputTokens: 100, costUsdTicks: 50_000_000, modelUsage: { 'grok-x': {} } };
	writeFileSync(join(folder, 'updates.jsonl'), [
		row(0, { sessionUpdate: 'user_message_chunk', content: { text: 'Fix it.' } }),
		row(10, { sessionUpdate: 'tool_call', toolCallId: 'c1', rawInput: { variant: 'Bash', command: 'node --test' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command' } } }),
		row(20, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [], rawOutput: { exit_code: 1 } }),
		row(30, { sessionUpdate: 'turn_completed', stop_reason: stop, usage })
	].map((value) => JSON.stringify(value)).join('\n'));
	const stdout = lines([{ type: 'text', data: 'x' }, { type: 'end', stopReason: stop, sessionId: 'sid', cwd: '/clone', total_cost_usd: 0.005, ...end }]);
	return { home, stdout };
}

test('grokOutcome: rows from the session in the home, the cost from end, and a failed command', () => {
	const { home, stdout } = grokSession('grok-ok');
	const outcome = grokOutcome(stdout, { model: 'grok-x', prompt: 'Fix it.', start: START, home });
	assert.deepEqual([outcome.costUsd, outcome.isError, outcome.note], [0.005, false, undefined]);
	const scored = scoreRun(outcome.entries!, {}, 'sid', {})!;
	assert.deepEqual([scored.metrics.errors, scored.metrics.toolCalls], [1, 1]);
});

test('grokOutcome: a partial cost is unknown; another stop reason, an error line or no end is an error', () => {
	const partial = grokSession('grok-partial', 'end_turn', { cost_is_partial: true });
	const unknown = grokOutcome(partial.stdout, { prompt: 'x', start: START, home: partial.home });
	assert.deepEqual([unknown.costUsd, unknown.isError, unknown.note], [null, false, 'grok reported no complete cost: the cost is unknown']);
	const refused = grokSession('grok-refusal', 'refusal');
	assert.equal(grokOutcome(refused.stdout, { prompt: 'x', start: START, home: refused.home }).note, 'grok stopped with refusal');
	// An error line has no session id: the id of the runner still finds the session.
	const cut = grokSession('grok-error');
	const errored = grokOutcome(lines([{ type: 'error', message: 'stopped' }]), { prompt: 'x', start: START, home: cut.home, sessionId: 'sid' });
	assert.deepEqual([errored.isError, errored.note, scoreRun(errored.entries!, {}, 'sid', {})!.metrics.toolCalls], [true, 'stopped', 1]);
	const failed = grokOutcome(lines([{ type: 'error', message: 'quota' }]), { prompt: 'x', start: START, home: join(root, 'none') });
	assert.deepEqual([failed.isError, failed.note], [true, 'quota; grok wrote no session: the run has no steps']);
	assert.equal(grokOutcome('', { prompt: 'x', start: START, home: join(root, 'none') }).note, 'grok printed no end event; grok wrote no session: the run has no steps');
});
