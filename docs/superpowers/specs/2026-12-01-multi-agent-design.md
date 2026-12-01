# Multi-agent: read and evaluate sessions of Codex, opencode and Grok

Date: 2026-12-01. Status: approved.

## Intent

A developer who uses several coding agents sees all the sessions in one viewer, with the same measures: tokens, errors, loops, checks, knowledge-base searches. The same developer evaluates each agent with the eval runner. Today the observation tools read Claude Code only, and the eval runner starts Claude Code, Codex and opencode.

## Goals

- The viewer, the waste table and the context tracer read the sessions of Codex, opencode and Grok.
- The eval runner starts Grok.
- A figure that an agent does not give shows as unknown. It is never 0 and never a guess.
- A fourth agent costs one reader and its tests.

## Non-goals

- Gemini CLI, Cursor, and other agents. The reader contract lets them come later.
- A warning before a cold cache, and a hook check, for the new agents. See "What waits for a measure".
- Writing to the files of an agent.

## Anti-goals

These make the work a failure even if it runs:

- One request, or one token, counted twice: a forked session copies the history of its parent.
- A reader that reads a credential. The opencode database and the home of each agent hold logins.
- A change in the numbers of the Claude Code sessions.
- A format change of an agent that gives an empty or false result with no message.

## What the formats are

Measured on one machine on 2026-12-01, on structure and counts only. No prompt text was read.

| | Codex 0.170 | opencode 2.4 | Grok 1.0 |
|---|---|---|---|
| Place | `~/.codex/sessions/Y/M/D/rollout-*.jsonl` | `~/.local/share/opencode/opencode.db` (SQLite) | `~/.grok/sessions/<cwd>/<id>/` |
| Size of the sample | 2119 files, from 0.138 to 0.170 | 228 sessions | 7 sessions, 15 tool calls |
| Commands | `item_completed` rows (`CommandExecution`, with the command and the exit code) from 0.149. Before: `function_call` | tool parts: name, input, state, times | `chat_history.jsonl` (no time), `updates.jsonl` (with times) |
| Tokens | per request: `token_usage_record` from 0.153; before: `token_count` | per step or message | per turn: `usage.json` |
| Cost | none | per message; 0 for the 21 sessions that only v2 wrote | per turn, in ticks, when complete |
| Subagents | `parent_thread_id`, `forked_from_id`, `subagent_history_start_ordinal` | `parent_id` | `subagents/*/meta.json` |
| Writes of the cache | `cache_write_input_tokens` | `cache.write` | `cacheCreationTokens` |

Four facts drive the design:

1. **The Codex format changed often.** From 0.146, the tool `exec` takes code, so the tool call does not hold a plain command. The `item_completed` rows do. Versions 0.144 and 0.146 have `exec` and no `item_completed`: their commands are partly unknown.
2. **Codex sessions overlap.** 53 of 1189 recent files hold two `session_meta` rows, and 25 of 1151 have a sum of requests that differs from their own total. Forks explain some. The probe did not prove that they explain all.
3. **opencode has two table sets.** `session`, `message` and `part` are v1. `session_v2` and `session_message` are v2: 194 sessions are in both, 21 in v2 only, and 13 in v1 only.
4. **Claude Code starts other agents.** Most recent Codex sessions have the originator `Claude Code`. They are real spend and not a double count, and the viewer must name their origin.

## Approaches

1. **One reader per agent, to the Claude Code row format (recommended).** A reader gives rows in the format that `parse.ts`, `tracer.ts`, `waste.ts` and `behavior.ts` read today. `eval-runner/agents.ts` already does this for the output of Codex and opencode. Nothing after the reader changes, so the Claude Code numbers cannot move. Cost: the format of one agent becomes the internal format, and some of its ideas have no equal elsewhere.
2. **A neutral session format.** Each reader, Claude Code too, gives neutral events, and the four tools are rewritten on them. Cleaner, and it touches about 1200 lines and all their tests for no new result.
3. **Support in each tool.** Each tool learns each format. Rejected: four tools times four formats.

## Design

### The reader contract

A new folder `readers/`, with one module per agent and an index.

```ts
type AgentName = 'claude' | 'codex' | 'opencode' | 'grok';
type SessionRef = { agent: AgentName; id: string; project: string; path: string; mtimeMs: number; parentId?: string; origin?: string };
type SessionRows = { rows: unknown[]; subagents: Record<string, AgentMeta>; title?: string; costUsd?: number | null; unknown: string[]; problems: string[] };
type Reader = { agent: AgentName; list(sinceMs: number): SessionRef[]; read(ref: SessionRef): SessionRows };
```

- `unknown` names what the session does not say (`cost`, `commands`, `requests`). The viewer shows "inconnu" for it, and an aggregate leaves the session out of that column and says how many it left out.
- `problems` counts the rows that the reader does not know. The build prints them per agent and version, and the viewer shows a notice. A version with more than half of its rows unknown fails the read of that session, with a message.
- `list` returns nothing when the home of the agent does not exist.

`session-explorer/build.ts` and `context-tracer/tracer.ts` loop over the readers in place of `~/.claude/projects`. The Claude Code reader is the present code, moved. `--agent <names>` and `"agents"` in the config limit them. The default is all the agents found.

The regex `--projects` matches a Claude Code folder name today. For the other agents it matches the working directory, written the same way (each character that is not a letter or a digit becomes `-`), so one regex serves all. This rule gives the Claude Code folder name for 6923 of 6924 sessions. A Claude Code session keeps its real folder name. Session ids get the agent as a prefix in the output (`codex:<id>`), and a Claude Code id stays as it is: the saved links keep working.

### Codex

- Rows come from `item_completed` when the file has it, else from `response_item`. Never from both.
- A request is one `token_usage_record`, by `response_id`, once. Without it, the difference between two `token_count` totals.
- `cached_input_tokens` is a part of `input_tokens`: the fresh tokens are the rest, less the cache writes. A test on synthetic rows fixes the sum.
- A fork starts after `subagent_history_start_ordinal`. Before the reader is written, a probe on the 53 and the 25 files above gives the rule, with numbers only. If some files stay unexplained, the session has `unknown: ['requests']`.
- A subagent file joins its parent as an agent of the parent session, by `parent_thread_id`. Without its parent in the window, it is a session of its own, marked as such.

### opencode

- `node:sqlite`, read only. It is part of Node, so there is still no dependency. A Node without it gives one clear message.
- The reader names the columns it selects, from the five session tables only. A test checks that no other table is in its SQL: the same file holds `credential` and `account`.
- v2 wins for a session that is in both sets.
- A cost of 0 with billed tokens is unknown, as in `agents.ts`.

### Grok

- Tool calls from `updates.jsonl`, joined to `chat_history.jsonl` by the call id. Tokens and cost from `usage.json`, per turn: the viewer draws one request per turn and says so.
- A cost is known only when Grok reports a complete one.
- The sample is 7 sessions. The reader is marked experimental in the README until 50 sessions read with no problem.

### Prices

Codex gives no cost. The config gets `prices`: `{ "<model>": { "input", "output", "cacheRead", "cacheWrite" } }`, in dollars per million tokens, with no default for a model of another vendor. Without a price, the cost is unknown and the tokens show. A Codex plan is a subscription, so the viewer writes "au tarif API" next to a computed cost.

### Waste table and tracer

- Error loops, retries, subagent cost and the behavior metrics apply to each agent that gives commands and results.
- Cold resumes and cache invalidations stay Claude Code only. They use its cache prices and lifetimes.
- A shell command has the same classes for each agent. `apply_patch` and `FileChange` are edits.
- The table gets one block per agent. There is no grand total of dollars over agents when one of them is unknown.

### Viewer

An agent filter next to the session picker, and the agent name on each session. No new page.

### Eval runner: Grok

- `agent: "grok"` in a config: `grok -p --output-format streaming-json`, with a private `GROK_HOME` that holds only the login, a sandbox profile that writes in the clone only, and no hook or rule of the user. Grok also reads `~/.claude/settings.json` hooks by default: the private home must turn this off. If it cannot, the config must run in a container, and the runner refuses it otherwise.
- The first step is a free check of the flags with a dry run, then one paid run of about 0.10 $ with the agreement of the owner.
- Codex and opencode configs keep their own code. They share the item-to-row functions with the new readers.

### What waits for a measure

- **cache-warn for Codex.** On 152 requests after a pause of 5 to 60 minutes, the median cached share is 0.86 to 0.88, and 9 to 18 % of these requests have less than half of their input cached. After a pause under 5 minutes, it is 0.99 and 1 %. So a cold cache exists and is rarer than on Claude Code. The waste in dollars comes first, from the reader, and the decision after it.
- **eval:mine** keeps reading Claude Code sessions only, until the readers have run for a while.
- **hook-heartbeat.** The probe found no row about hooks in the main row types of Codex, and no hook row in the Grok sample. The present verdict needs such rows. The tool stays Claude Code only, and says so.

## Delivery

Each step is a pull request and can stop there.

1. The contract, the Claude Code reader, and a golden test: the output of the build on a fixture is the same, byte for byte, before and after.
2. Codex: the probe on forks, the reader, the config prices, the filter in the viewer.
3. opencode.
4. The waste table and the tracer for each agent.
5. Grok: the reader, then the eval runner.

## Tests

- Synthetic rows only. No fixture comes from a real session.
- Per reader: each row type, an unknown row type, a cut last line, a file that another process is writing, a fork, a subagent, a session with no cost.
- A count check on the real sessions, by hand and with numbers only, before each merge: requests and tokens of the reader against the totals that the agent saved.

## Decisions of the owner

The owner agreed with the three recommendations.

1. **Prices of the Codex models.** Recommended: unknown by default, and you fill `prices` if you want dollars.
2. **Codex sessions before 0.149** (343 files). Recommended: read what they give, and mark the commands unknown for the versions that hide them.
3. **Order.** Recommended: Codex first, for its 2119 sessions. Grok last, for its 7.
