#!/usr/bin/env node
// A fake `grok` for the tests. It writes the session that a real run writes in GROK_HOME and prints
// `--output-format streaming-json` events. FAKE_AGENT_RECORD names a file where it writes its argv, its cwd, its
// prompt, HOME and GROK_HOME, the files of the home and GROK_FOLDER_TRUST.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
	console.log('grok 0.0.0 (fake) [stable]');
	process.exit(0);
}
// `grok models` checks the login. FAKE_GROK_SIGNED_OUT makes it fail.
if (args[0] === 'models') {
	if (process.env.FAKE_GROK_SIGNED_OUT) {
		console.error('Not signed in');
		process.exit(1);
	}
	console.log('grok-x');
	process.exit(0);
}
const option = (name) => args[args.indexOf(name) + 1];
const prompt = readFileSync(option('--prompt-file'), 'utf8');
const cwd = option('--cwd');
const sessionId = option('-s');
appendFileSync(join(cwd, 'agent-output.txt'), `agent was here: ${prompt.trim()}\n`);
const { HOME: home, GROK_HOME: grokHome } = process.env;
if (process.env.FAKE_AGENT_RECORD) {
	writeFileSync(process.env.FAKE_AGENT_RECORD, JSON.stringify({ args, prompt, cwd: process.cwd(), home, grokHome, homeFiles: readdirSync(home).sort(), grokFiles: readdirSync(grokHome).sort(), folderTrust: process.env.GROK_FOLDER_TRUST }));
}
const at = Date.now();
const row = (ms, update) => ({ method: 'session/update', params: { sessionId, _meta: { agentTimestampMs: at + ms }, update }, timestamp: Math.floor((at + ms) / 1000) });
const usage = { inputTokens: 1000, cachedReadTokens: 800, cacheCreationTokens: 0, outputTokens: 100, reasoningTokens: 50, totalTokens: 1100, modelCalls: 2, costUsdTicks: 50_000_000, modelUsage: { 'grok-x': {} } };
const folder = join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId);
mkdirSync(folder, { recursive: true });
const updates = [
	row(0, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } }),
	row(10, { sessionUpdate: 'tool_call', toolCallId: 'c2', status: 'in_progress', rawInput: { file_path: join(cwd, 'agent-output.txt'), content: 'x' }, _meta: { 'x.ai/tool': { name: 'write' } } }),
	row(20, { sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed', content: [] }),
	row(30, { sessionUpdate: 'tool_call', toolCallId: 'c1', status: 'in_progress', rawInput: { variant: 'Bash', command: 'node --test' }, _meta: { 'x.ai/tool': { name: 'run_terminal_command' } } }),
	row(40, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }], rawOutput: { exit_code: 0 } }),
	row(50, { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage })
];
writeFileSync(join(folder, 'updates.jsonl'), updates.map((value) => JSON.stringify(value)).join('\n') + '\n');
const events = [
	{ type: 'tool_call', toolCallId: 'c1', toolName: 'run_terminal_command', status: 'in_progress', rawInput: { command: 'node --test' } },
	{ type: 'text', data: 'Done.' },
	{ type: 'end', stopReason: process.env.FAKE_GROK_STOP ?? 'end_turn', sessionId, cwd, usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 800 }, total_cost_usd: 0.005 }
];
for (const event of events) console.log(JSON.stringify(event));
