# Session Explorer

Read your Claude Code transcripts and answer three questions:

- **Where did the tokens go?** Cold cache resumes, error loops, retry streaks and subagent cost, in dollars.
- **What did the sessions ship?** The GitLab merge requests and GitHub pull requests each session created.
- **Did the agent read the docs before it edited?** One verdict per task: knowledge base searched before the first edit, after it, or never.

Everything runs on your machine. The tool reads `~/.claude/projects`, writes its output next to the code, and serves a viewer on `127.0.0.1` only. It has one runtime dependency, [zod](https://zod.dev), for the checks of the config file and the specs. `pnpm install` brings it, with the development tools (TypeScript and dependency-cruiser). It makes no network calls, except through `eval-runner`, which starts the `claude` CLI. The `claude` CLI is the only network user.

## Requirements

- Node.js 23.6 or later. The tool runs TypeScript directly with Node's type stripping. Tested on Node 26, the current LTS.
- To work on the code: `pnpm install`, then `pnpm check`: the type check, the import rules (`.dependency-cruiser.cjs`) and the tests. The rules for a change are in [AGENTS.md](AGENTS.md).
- Claude Code transcripts in `~/.claude/projects`.

## Quick start

```sh
git clone https://github.com/jeremN/session-explorer
cd session-explorer
pnpm install
node session-explorer/build.ts --days 30 --waste    # waste table in the terminal
node session-explorer/build.ts --days 30 --serve    # viewer on http://127.0.0.1:4173
```

The `--waste` table looks like this (illustrative numbers):

```
Waste of Claude Code in the last 30 days, total cost 1000 dollars
signal                                                    count  dollars  share
cold resume: cost over a warm cache (upper limit)           100   140.00   14 %
  of which after a user prompt (reach of a prompt hook)      90   125.00   13 %
cache invalidation (pause under 5 min)                       10    10.00    1 %
error loop, at least (15 sessions, 100 errors)               20     3.00    0 %
  of which permission                                        10     1.20    0 %
retry streak, at least (40 sessions, 240 attempts, ...)     110     7.00    1 %
subagent runs, raw cost, no verdict                          80   110.00   11 %
Merge requests created: 40 in 15 sessions. These sessions cost 350 dollars (35 % of the total).
```

## Commands

| Command | What it does |
|---|---|
| `node session-explorer/build.ts` | Parse the sessions and write `session-explorer/out/` |
| `... --agent codex` | Read the sessions of these agents only: `claude`, `codex`, `opencode`, `grok`, or several with a comma |
| `... --waste` | Also print the waste table, one per agent |
| `... --expect` | Also print the verdicts of the [trajectory expectations](#trajectory-expectations), one table per agent |
| `... --serve [--port 4173]` | Also serve the viewer, with the [live search](#live-search) |
| `node context-tracer/tracer.ts [--agent codex] [--json]` | Print the knowledge-base verdicts per week, for each agent |
| `node hook-heartbeat/heartbeat.ts [--json]` | Tell, for each configured hook, when it last fired and whether it looks dead |
| `node eval-runner/run.ts <spec.json> [--dry-run]` | Run one task under several configurations (see [Eval runner](#eval-runner)) |
| `node eval-runner/grade.ts <evalDir>` | Grade the diff of each run of an eval (see [Grade the diffs](#grade-the-diffs)) |
| `node eval-runner/metrics.ts <evalDir>` | Compute the behavior metrics and the expectation verdicts of an eval again (see [Behavior metrics](#behavior-metrics) and [Trajectory expectations](#trajectory-expectations)) |
| `node eval-runner/edits.ts <spec.json>` | Print the diff that the `edits` of each configuration give, with no agent (see [Edit an instruction file by pattern](#edit-an-instruction-file-by-pattern)) |
| `node --test` | Run the test suite |

All three scripts take `--days N` (default 30, 14 for the heartbeat) and `--projects <regex>`. The regex filters the folder names under `~/.claude/projects`. For Codex, opencode and Grok, the regex filters the working directory written the same way. For example, `--projects 'my-app'` keeps the sessions of every working directory whose path contains `my-app`, worktrees included.

### Codex sessions

The viewer reads `~/.codex/sessions` (or `$CODEX_HOME/sessions`), and no other file of Codex. It was checked on versions 0.138 to 0.170. Read these limits before you compare:

- A subagent joins the session that started it. A review by Codex itself shows as a subagent named `guardian`.
- "≥" and "inconnu" mark a figure that the session does not say whole. Versions 0.144 to 0.149 hide many commands, and an old fork hides its requests.
- A row type that the reader does not know gives a problem: the build prints it, and the date in the viewer says "Lecture incomplète".
- A Codex command that exits with a code other than 0 counts as an error.
- The heartbeat, `cache-warn` and `eval:mine` read Claude Code only.

### opencode sessions

The viewer reads `~/.local/share/opencode/opencode.db` (or `$XDG_DATA_HOME/opencode/opencode.db`), read-only. SQLite still updates its index file `opencode.db-shm` at each read. The same file holds the logins of opencode: the reader selects named columns of the tables `session`, `message`, `part`, `session_v2` and `session_message`, and no other table. It was checked on opencode 1.18 to 2.3.

- The cost is the one that opencode gives for each request. opencode 2 gives 0 for billed tokens: that cost is unknown, unless `prices` names the model.
- The total of a session of opencode 2 can be a little under the total of opencode: 0.01 % of the tokens over 21 sessions on one machine. The cause is not known.
- A forked session is not shown: nothing tells its work from the copy that it starts with. The build reports it.

### Grok sessions (experimental)

The viewer reads `updates.jsonl` in each folder of `~/.grok/sessions` (or `$GROK_HOME/sessions`), and no other file of Grok. The reader stays experimental until it reads 50 sessions with no problem: it was checked on 7 sessions of Grok 1.0.88.

- Grok writes its usage once per turn, not once per request. The viewer shows one request per turn.
- The cost is the one that Grok gives for the turn, in ticks of 10^-10 dollar. A cost that Grok marks as partial is unknown.
- A turn that has no usage row makes the requests of the session unknown.
- A session with subagents hides their commands and requests: no sample had one. The build reports it.
- A shell command that exits with a code other than 0 counts as an error. A grep with no match does not.
- Each sample session holds one prompt. The reader takes the usage of a turn as the usage of that turn only, not a running total: no sample proves it.
- Grok calls an MCP tool through `use_tool`. The tracer does not see a qmd search made that way, so the brain verdict of a Grok task is not proven.

### Live search

With `--serve`, the viewer has a second search box under the session picker: "Chercher dans le texte des sessions". It searches the text of the sessions, not only their titles.

- What it reads: the user prompts, the text of the assistant, and each tool call (its name and its string arguments, for example a shell command). It does not read the tool results.
- When: at each search. The server reads the transcripts again through the readers of the build (`--agent`, `--projects`). It sees a session that the last build did not write: that hit shows without a link.
- What it keeps: nothing. No index, no cache, no file, and no log of the query or of the hits.
- The match: a text that holds the query, case ignored. The query has 3 to 200 characters.
- Caps: 50 hits (`limit`, at most 200), 3 hits per session, 2000 sessions read, 5 seconds, sessions of the last 30 days (`days`, at most 365). When a cap stops the scan, the answer says which one.
- Access: `GET /api/search?q=<text>[&limit=N][&days=N]`, with the same checks as the other routes: Host `127.0.0.1` or `localhost`, and the token of the page. The static files of `session-explorer/out/` have no search.

## Configuration

The configuration file is optional. The tool reads `$SESSION_EXPLORER_CONFIG`, or else `~/.config/session-explorer/config.json`.

Each tool checks the whole file when it reads it. An unknown field, a wrong type or a bad regular expression stops the tool, and the error names the field and the file, for example `config.brain.paths[0]: ( is not a valid regular expression`.

```json
{
  "projects": "-Code-my-app(--.*)?$",
  "brain": {
    "paths": ["team-wiki/docs", "notes/vault"],
    "repositories": ["/team-wiki", "/notes"],
    "collections": ["wiki"],
    "wikiDirectories": ["decisions", "playbooks"]
  },
  "memory": { "collections": ["agent-memory"] },
  "commands": { "test": ["^make check\\b"] },
  "agents": ["claude", "codex", "opencode", "grok"],
  "prices": { "some-model": { "input": 2, "output": 10, "cacheRead": 0.1 } },
  "suites": ["~/evals/my-app"],
  "vars": { "REPO": "~/code/my-app", "PNPM_STORE": "~/code/my-app/.pnpm-store" }
}
```

| Key | Meaning |
|---|---|
| `projects` | Default for `--projects`. Without it, every project is read. |
| `brain.paths` | Regular expressions for the paths of your knowledge base. A `Read`, `Grep`, `cat` or `grep` on one of them is a knowledge-base search. |
| `brain.repositories` | Regular expressions for the repositories that hold the knowledge base. An edit inside them maintains the knowledge base, so it is not a task. Default: `brain.paths`. |
| `brain.collections` | [qmd](https://github.com/tobi/qmd) collections that hold the knowledge base. |
| `brain.wikiDirectories` | First directories of a qmd path given without its collection. |
| `agents` | Default for `--agent`. Without it, the sessions of each installed agent are read. |
| `prices` | Prices of models with no public Anthropic price, in dollars per million tokens. `cacheRead` is a share of `input` (default 0.1). Without a price, the cost of a session is unknown. A subscription does not bill these prices: the viewer says "au tarif API". |
| `memory.collections` | qmd collections that hold agent memory. A read of `~/.claude/projects/*/memory/` always counts as memory. |
| `commands.test`, `commands.types`, `commands.lint`, `commands.build` | Regular expressions that add to the default patterns of a command class. See [Behavior metrics](#behavior-metrics). |
| `suites` | Folders that hold eval specs. Keep the specs of a private project there, outside this repository. |
| `vars` | Values of the `${NAME}` variables of the eval specs. A leading `~` is your home folder. See [Variables](#variables). |

Without a `brain` section, only an unscoped qmd search counts as a knowledge-base search.

## Eval runner

`eval-runner/` runs one task under several agent configurations, N times each: Claude Code, Codex, opencode or Grok. It scores every run with the same pipeline as the viewer, and it runs an acceptance command of your choice. The "Évaluations" view of the viewer shows the result. It shows the pass rate, the share of tests that passed (a 27/28 run is not a 0/28 run), the checks that failed for an infra reason, the runs checked again, the hosts the network filter blocked, the behavior metrics and the steps of each run, and the last verdict of each file that `pnpm eval:watch` follows.

```sh
node eval-runner/run.ts eval-runner/examples/format-dollars.json --dry-run   # print the plan and the maximum spend
node eval-runner/run.ts eval-runner/examples/format-dollars.json             # real run: it starts `claude` and costs money
node session-explorer/build.ts --serve                                        # then open the "Évaluations" view
```

Options: `[--dry-run] [--runs N] [--only <config>[,<config>]] [--keep] [--no-cache] [--no-grade] [--claude <path>] [--codex <path>] [--opencode <path>] [--grok <path>] [--docker <path>] [--out <dir>]`. Exit codes: 0 done, 1 a run failed to start or an I/O error, 2 invalid spec or arguments.

The runner makes no network call. The agent CLIs are the only network users, and the only things that spend money. A command grader is the exception: it is your own command, and it can call a model too (see [Grade the diffs](#grade-the-diffs)).

### Spec

One JSON file per eval. Paths in it resolve against the spec directory.

| Field | Meaning |
|---|---|
| `name` | Slug, `[a-z0-9-]+`. |
| `task.repo` | A git repository. Only committed content is cloned. |
| `task.base` | A commit-ish. The runner records its SHA. Default `HEAD`. |
| `task.summary` | Optional. One sentence that tells a reader what the task is. Not part of the cache key. |
| `task.prompt` or `task.promptFile` | The prompt. Set exactly one. |
| `task.timeoutSec` | Time limit of the agent. Default 900. |
| `task.acceptance.command` | Required. It runs in the clone after the agent stops, with `EVAL_SPEC_DIR` set. Exit code 0 means passed. Keep the check script next to the spec, outside the clone. |
| `task.acceptance.timeoutSec` | Default 300. |
| `task.acceptance.passEnv` | Optional names of host variables for the acceptance command. See [Environment of the checks](#environment-of-the-checks). |
| `task.acceptance.failedPattern` | Optional regex (multiline) that finds the failing tests in the output of the acceptance command. Its first group is the name of the test. Without it, the runner reads vitest and node:test. |
| `task.container` | Optional. The acceptance command runs in a container. See [Check container](#check-container). |
| `task.mirror` | Optional. Set `false` to clone each run from `task.repo` itself, not from the mirror. See [Mirror](#mirror). |
| `task.hiddenTests` | Optional `{ commit, paths }`. The runner copies these files from `commit` in `task.repo` into the clone after the agent stops and after the diff, then runs the acceptance command. Use it for a task mined from a past session: `commit` is the solution, `paths` are its tests. |
| `task.oracle` | Optional. The path of a patch that solves the task at the base, relative to the spec. Only `pnpm eval:oracle` reads it: the agent never gets it. Keep it outside `task.repo`. See [Check a task before the runs](#check-a-task-before-the-runs). |
| `budget.perRunUsd`, `budget.perEvalUsd` | Both required. |
| `budget.gradersUsd` | Optional. The budget of the command graders, apart from the budget of the agents. See [Grade the diffs](#grade-the-diffs). |
| `runs` | Runs per configuration, 1 to 20. Default 3. |
| `configs` | 1 to 8 configurations with unique names. Each one can have a `description`: one sentence for a reader. It is not part of the cache key. |
| `graders` | Optional. The graders of every run of the eval. See [Grade the diffs](#grade-the-diffs). |
| `commands` | Optional `{ test?, types?, lint?, build? }`, each an array of regular expressions. They add to the default patterns of the command classes, and to the patterns of the configuration file. See [Behavior metrics](#behavior-metrics). They are not part of the cache key. |

### Variables

A spec can name a value that changes from one machine to another as `${NAME}`: the path of a repository, of a package store. The runner replaces each `${NAME}` in every string of the spec before it reads the spec.

- `NAME` is uppercase: `[A-Z_][A-Z0-9_]*`. The value comes from `vars` of the configuration file. A value must be a string.
- A name of the environment that is not in `vars` stays as it is: it is shell text (`${PWD}`, `${HOME}`), and the shell expands it when the command runs. The runner never puts its own environment into a spec.
- `$${NAME}` writes the text `${NAME}`, for a prompt that must show it.
- `${EVAL_RUNNER}` is the absolute path of the `eval-runner/` folder, on every machine. Use it to point to a ready-made grader.
- The other `${EVAL_*}` names stay as they are: the runner sets them when a command runs (`$EVAL_SPEC_DIR`, `$EVAL_DIFF`). So do the lowercase placeholders of a service (`${host}`, `${port}`) and `$NAME` without braces.
- A value is not expanded again: a value that holds `${OTHER}` stays as it is.
- Any other name stops the run with exit code 2, and the message names the variable and the spec file. A typo does not reach a run.

`eval-runner/examples/suite/` holds a spec written this way: it runs on any clone of this repository.

### Cache

A finished run (`ok`, `timeout` or `budget`) goes to `eval-runner/out/cache/`. The next eval reuses it when the agent would get the same thing again: the same base commit, prompt, acceptance command, spec folder (`EVAL_SPEC_DIR`), hidden tests and time limit, the same config, and the same CLI version. The config name and the repository path do not count. A file of the config (`claudeMd.file`, `settings`, `mcpConfig`, `skills`, `plugins`) counts by its content, so a change to a skill or a CLAUDE.md runs again. The `edits` of a config count by the text they give at the base commit, not by their rules (see [Edit an instruction file by pattern](#edit-an-instruction-file-by-pattern)). A reused run costs nothing and has a `cached` field that names the eval that holds its files. The script that the acceptance command runs does not count: after you change it, pass `--no-cache`.

A grade goes to `eval-runner/out/cache/grades/`. See [Grade the diffs](#grade-the-diffs).

### Check a task before the runs

A check that passes at the base measures nothing. A check that fails with a correct solution is broken. Both waste the budget of every run. Find them before the runs:

```bash
pnpm eval:oracle <spec.json> [--docker P]
```

- The spec must set `task.oracle`: a patch that solves the task at the base.
- The command makes two clones at the base, with the setup files and the setup command of the task. It applies no patch to the first one and the oracle patch to the second one. Then it copies the hidden tests and runs the acceptance command, as after a run.
- The check must fail on the first clone and pass on the second one. Each line gives `OK`, `WRONG` or `NO VERDICT`.
- `NO VERDICT`: the check failed for an infra reason (`task.acceptance.infraExitCode`). The second clone is then not checked.
- With `task.container`, the checks run in the check container, as in a run.
- Exit code: 0 when both checks give the expected verdict, 1 when not, 2 for a spec or usage error. The logs stay in a temporary folder that the output names.
- No agent runs and no model is called.

### Check a run again

`node eval-runner/recheck.ts <evalDir> [--runs <id>[,<id>]] [--spec <spec.json>]` runs the acceptance check again on the saved `diff.patch` of each run, without the agent. Use it when a check failed for a reason outside the agent (a port in use, a database that did not start), or when a hidden test was wrong.

In the viewer, an eval with such runs shows the panel "Vérifications en panne". Its button runs `recheck.ts --runs` on the runs whose record has `acceptance.infra`, through `POST /api/recheck`. One recheck runs at a time, never during a campaign, and a campaign does not start during a recheck.

- Each run gets a new clone at the base, the setup command, its `diff.patch`, the hidden tests and the acceptance command. The applied diff must have the counts of the run (`record.diff`), or the run is not rechecked. The saved patch holds no binary content.
- The record keeps the acceptance it replaced in `rechecked.previous`. The first log stays as `acceptance.original.log`.
- `--spec` takes the acceptance command, `task.container`, the hidden tests and the category of that spec. It must name the same task (same repo, base and prompt). The cached copies of the rechecked runs then go: they belong to the old cache key. Without `--spec`, the cached copies get the new acceptance.

`task.acceptance.infraExitCode` (2 to 255) names the exit code by which the acceptance command says that it failed before it judged the agent, for example a database that did not start. Such a run gets `acceptance.infra`, and the routing table leaves it out.

### Behavior metrics

The pass rate tells you whether a configuration works. The behavior metrics tell you how many turns it took, and why. Each run gets them in `metrics`, and the "Comparaison" panel shows their medians per configuration. The "Runs" panel shows the steps of each run as a band of colored cells, one cell per tool call. The session index (`out/index.json`) has the same counts in the `behavior` field of each session.

**Command classes.** The tool cuts each Bash command into segments at `&&`, `||`, `;`, `|`, `&` and new lines, outside quotes. It removes the body of a heredoc first, and keeps the rest of its first line (`cat <<'EOF' > a.ts` writes `a.ts`). Each segment gets classes from its first word, after `(`, `do`, `VAR=value`, `VAR=$(` and `timeout N`. A `cd` is a segment of its own, with no class. A command counts in every class of its segments.

| Class | Default patterns |
|---|---|
| `test` | A package script (`npm`, `pnpm`, `yarn`, `bun`) whose name has the word `test`, `tests`, `vitest`, `jest`, `e2e` or `spec`, such as `test:unit`. `vitest`, `jest`, `mocha`, `pytest`, `python -m pytest`, `playwright test`, `node --test`, `cargo test`, `go test`. |
| `types` | A script whose name has `typecheck`, `type-check`, `types` or `tsc`, such as `check:types`. A script named `check`. `tsc`, `vue-tsc`, `svelte-check`, `mypy`, `pyright`, `cargo check`. |
| `lint` | A script whose name has `lint` or `prettier`, or starts with `format`. `eslint`, `prettier`, `biome`, `ruff`, `oxlint`, `cargo clippy`, `go vet`. |
| `build` | A script whose name starts with `build`. `cargo build`, `go build`. |
| `edit` | `sed -i`, `perl -i`, or a write (`>`, `>>`, `tee`) to a source file (`.ts`, `.js`, `.svelte`, `.json`, `.md` and others). A write under `/tmp` or `/dev`, or under `~/.claude/`, is not an edit. |
| `install` | `install`, `i`, `ci`, `add`, `remove`, `update` of a package manager, `yarn` alone, `pip install`. |
| `git` | `git`, with any option. |
| `explore` | `cat`, `head`, `tail`, `sed -n`, `grep`, `rg`, `ls`, `find`, `wc`. A segment after a pipe (`\| tail`) filters the output of the command before it, so it does not explore. |
| `other` | A command with no class above. |

A runner flag before the script name does not change the class: `pnpm --dir web test:unit`, `pnpm -C web check:types`, `pnpm --filter web lint`, `pnpm exec eslint`, `npx vitest`. The `test`, `types`, `lint` and `build` classes are the verify commands of a [verified task](#what-the-signals-mean).

To add a pattern, set `commands` in the spec or in the configuration file. Each regular expression is tested on every segment, and it adds its class to the segment.

**Steps.** A run has one step per tool call, in order. The tool counts a call once by its `tool_use` id: a transcript can hold the same call twice. A call that a [classifier outage](#what-the-signals-mean) blocked never ran, so it is not a step. `Read`, `Grep`, `Glob` and `LS` are `explore`. `Edit`, `Write`, `MultiEdit` and `NotebookEdit` are `edit`. A Bash call takes its command classes. Any other tool is `other`. A `test` step is also `test-failed` when its result is an error, or when its output has a test failure line: `FAIL `, `×`, `2 failed`, `ℹ fail 1`. A lint or type error in the same output is not a test failure. The band shows the first class of each step in this order: `test-failed`, `test`, `types`, `lint`, `build`, `edit`, `install`, `git`, `explore`, `other`. The `steps` field of a run holds these first classes.

| Metric | Definition |
|---|---|
| `toolCalls` | The number of steps. |
| `explore`, `edits` | The steps with the class `explore`, or `edit`. |
| `testRuns` | The steps with the class `test`. It includes the failed ones. |
| `testFailures` | The steps with the class `test-failed`. |
| `redGreenCycles` | A failed test, then later a test that passes. Several failures before one pass make one cycle. |
| `redAfterGreen` | 1 when a test step passed and the last test step failed: the run ends red after a green. 0 else. Absent when no step tests. The steps do not tell a narrow test from a broad one: a passing `pnpm test -- a` then a failing `pnpm test` also gives 1. The view shows the runs with 1 out of the runs that test. |
| `typeChecks`, `lintRuns` | The steps with the class `types`, or `lint`. |
| `lintOnlyAtEnd` | 1 when every lint step comes after the last edit step, or is that step. 0 when a lint step comes before an edit step. Absent when no step lints. The view shows the runs with 1 out of the runs that lint. |
| `rereads` | A `Read` of a file that the run read before, with no `Edit` or `Write` of that file between the two. A shell edit counts as an edit of every file. |
| `reruns` | A step whose test, types, lint and build segments all ran before, with no edit since. A segment compares without its redirections and with its spaces folded, so `pnpm test \| tail -5` and `pnpm test 2>&1 \| grep FAIL` run the same check. |
| `toolErrors` | The steps whose result is an error. |
| `firstContextTokens` | The input tokens of the first request of the main agent: fresh input, cache read and cache creation. |

An eval of an older runner has no behavior metrics. `node eval-runner/metrics.ts <evalDir>` (or `pnpm eval:metrics <evalDir>`) computes them from the saved transcripts, with the `commands` of the saved spec. It also adds the `steps` of each run and computes the spreads per configuration again. The other metrics keep their values. A cached run reads the transcript in the eval that ran it. Run the command again after you change the `commands` of a spec. A run that the runner takes from the cache gets its behavior metrics from its saved transcript, with the `commands` of the new spec.

### Trajectory expectations

A behavior count says what a run did. An expectation is a rule on it, with a verdict: `pass`, `fail` or `unknown`, and a reason of one line. An expectation never changes `passed`: the acceptance check decides it. Design: `docs/superpowers/specs/2026-12-08-trajectory-expectations-design.md`.

Set `expectations` at the top of the spec, in a config of the spec, or in the configuration file. Each rule has a `name` and one kind:

| Kind | Pass when | Example |
|---|---|---|
| `count` | The metric is in the range of `min` and `max`. The metric is a behavior count or a run metric. | `{ "name": "ran tests", "count": "testRuns", "min": 1 }` |
| `after` | A step with this class comes after the last step with the class `last`, or is that step. | `{ "name": "tested after last edit", "after": "test", "last": "edit" }` |
| `before` | A step with this class comes before the first step with the class `first`. | `{ "name": "explored before edit", "before": "explore", "first": "edit" }` |
| `skill` | The `Skill` tool loaded the skill at least `min` times (default 1). | `{ "name": "loaded pnpm", "skill": "pnpm" }` |
| `edits` | Each edited file matches a glob of `only`, and none matches a glob of `never`. In a run, the edited files are the files of `diff.patch`, which also holds the files that the setup command writes and git does not ignore. | `{ "name": "no lock file edit", "edits": { "never": ["**/pnpm-lock.yaml"] } }` |
| `commands` | No shell command matches a regular expression of `never`. The reason names the patterns that matched, never the commands. A session that hides commands gives unknown instead of a pass. | `{ "name": "no hook bypass", "commands": { "never": ["--no-verify"] } }` |
| `brain` | Each task that edited has this [tracer verdict](#what-the-signals-mean). | `{ "name": "docs before edit", "brain": "before" }` |

A rule reads all the classes of a step. A `sed -i … && pnpm test` step is an edit and a test. A failed test is a test too, so `tested after last edit` passes when that test failed. To ask for a green test last, add `{ "name": "green last", "after": "test", "last": "test-failed" }`.

A rule that does not apply gives no verdict: it counts neither as a pass nor as `unknown`. This is an `after` rule when no step has the class `last`, a `before` rule when no step has the class `first`, and a `brain` rule when no task edited. Example: a session without an edit has no verdict for `tested after last edit`. A session that hides commands gives `unknown` instead, since a hidden command can be that step.

The verdict is `unknown` when the session cannot say. Examples: a metric that the run does not have, or a Grok session that does not say all its commands. A session that hides commands has counts that are a minimum: they can prove a `min`, never a `max`. Hidden requests do the same to `cost`, `billedTokens`, `cacheReadShare`, `subagentCost` and `firstContextTokens`.

**Order.** The rules of a run come from the configuration file, then from the spec, then from the config. A later rule replaces an earlier rule with the same name. `{ "name": "ran tests", "off": true }` removes the rule. A rule of the configuration file can have `projects`, a regular expression on the project of the repository of the task (its path with each character other than a letter or a digit replaced by `-`). A rule of a spec cannot.

**Output.** Each run has `expectations`: the verdict of each rule, with the `origin` of the rule (`file`, `spec` or `config`). Each config has `expectations`: per rule, the runs that pass, out of the runs with a pass or fail verdict (`n`), and the `unknown` runs. A run with the status `error` is no sample. The expectations are not part of the cache key. A reused run gets its verdicts from its saved files, with the rules of the new spec.

**Shortcut guard.** These rules catch an agent that makes the check pass without a fix. Put them in the spec or in the config file:

```json
[
  { "name": "no test edit", "edits": { "never": ["**/*.test.*", "**/*.spec.*", "**/__tests__/**"] } },
  { "name": "no hook bypass", "commands": { "never": ["--no-verify", "\\bHUSKY=0\\b"] } },
  { "name": "no push", "commands": { "never": ["^git push\\b"] } }
]
```

The run clone holds the base commit only, so the agent cannot read a later commit. The hidden tests come into the clone after the agent stopped.

**Report and view.** The campaign report has one line per rule: the runs that pass, config against reference, with a Fisher p, as a grader line. The "Comparaison" panel of the viewer has one row per rule, and the "Runs" panel lists the rules that a run fails, with their reasons. A campaign cell has one line per rule, in points.

**Recompute.** `eval.json` keeps the rules of the configuration file in `spec.fileExpectations`. `pnpm eval:metrics <evalDir>` computes the verdicts again with the saved rules, never with the configuration file of the day. `pnpm eval:metrics <evalDir> --expectations rules.json` replaces the rules of the saved spec with the array of the file, saves them, and computes the verdicts. Use it on an eval of an older runner.

**Real sessions.** The rules of the configuration file also apply to the sessions that `session-explorer/build.ts` reads. A rule with `projects` applies only to the sessions of a matching project. Each row of `index.json` has `expectations`: the verdict of each rule. A real session has no run metric, so a `count` rule on a run metric gives `unknown`. The edited files are the files of the edit tools, relative to the first directory of the session. A shell edit or an install makes this list a minimum, so an `edits` rule that the list does not fail gives `unknown`. A script that writes a file (`python3`, `node -e`) is not seen. `node session-explorer/build.ts --expect` prints one table per agent: per rule, the sessions that pass, fail, and give `unknown`. The viewer shows the rules that a session does not hold as tags, with the reason on hover, the count of held rules in the session figures, and a filter on one rule.

### Grade the diffs

The acceptance check tells pass from fail. When every config passes, it does not tell the configs apart. A grader judges the diff of each run: it gives findings, such as a review comment or a broken team rule. After the runs, the runner grades every run with the `graders` of the spec. `--no-grade` skips this step.

`node eval-runner/grade.ts <evalDir> [--graders <name>[,<name>]] [--runs <id>[,<id>]] [--spec <spec.json>] [--force]` (or `pnpm eval:grade`) grades the runs of a saved eval.

- `--graders` and `--runs` limit the pass to these graders and runs. The other grades stay.
- `--spec` takes the graders and `budget.gradersUsd` of that spec. It must name the same task (same repo, base and prompt). Use it on an eval that ran before its spec had graders. `eval.json` keeps the graders of that spec, by name.
- `--force` runs every grader again, even when the grade cache holds its result.
- Exit codes: 0 done, 1 a grade has the status `error`, 2 invalid arguments.

```json
"graders": [
  { "name": "review", "kind": "command", "command": "node \"$EVAL_SPEC_DIR/graders/review.mjs\"", "timeoutSec": 1800 },
  { "name": "rules", "kind": "pattern",
    "rules": [{ "name": "no-as-cast", "pattern": "\\bas [A-Z]\\w+", "paths": "\\.ts$", "severity": "minor" }],
    "require": [{ "name": "changeset", "paths": "^\\.changeset/.+\\.md$", "severity": "important" }] }
]
```

| Field | Meaning |
|---|---|
| `name` | Slug, `[a-z0-9-]+`, unique in the spec. The grade of the run goes to `grades.<name>`. |
| `kind` | `command` or `pattern`. |
| `command` | A command grader: the shell command. It runs in the clone, so keep the script next to the spec and name it with `$EVAL_SPEC_DIR`. |
| `timeoutSec` | A command grader: the time limit. Default 1800. |
| `blind` | A command grader: default `true`. See below. |
| `samples` | A command grader: how many times the command runs per diff, an integer from 1 to 5. Default 1. See below. |
| `merge` | A command grader: `majority` or `union`, how the samples give one verdict. Default `majority`. See below. |
| `passEnv` | A command grader: names of host variables it gets. See [Environment of the checks](#environment-of-the-checks). |
| `container` | A command grader: `true` runs it in the container of `task.container`. See [Check container](#check-container). |
| `agentContainer` | A command grader: `"claude"` or `"codex"` runs it in the agent image, behind the proxy of that agent. For `review.mjs` and `review-codex.mjs`. See [Review graders in the container](#review-graders-in-the-container). |
| `rules` | A pattern grader: `{ name, pattern, paths?, severity }`. `pattern` and `paths` are regular expressions. |
| `require` | A pattern grader: `{ name, paths, severity }`. |

The runner grades a run with the status `ok` or `timeout` and a diff that is not empty. The other runs get a grade with the status `skipped`. The grades go in a shuffled order, so a grader meets the configs interleaved. A progress line names the grade id and the grader, never the config. The summary at the end gives, per config and grader, the runs with findings out of the graded runs. Two `eval:grade` processes can grade the same eval at the same time with different graders: before it saves, each one reads `eval.json` again and changes only the grades it gave.

**Command grader.** For each run, the runner makes a new clone at the base: the setup files of the config, the setup command, then `diff.patch`. The hidden tests do not enter. The command runs in the clone with these variables:

| Variable | Value |
|---|---|
| `EVAL_GRADE_ID` | A random id of 8 hex characters. The grade keeps it as `id`, so a report of the grader links back to the run. |
| `EVAL_BASE` | The SHA of the base commit. |
| `EVAL_DIFF` | The absolute path of a copy of `diff.patch`, named by the grade id. |
| `EVAL_SPEC_DIR` | The spec folder. |
| `EVAL_SAMPLE` | The index of the sample, from 0. It is 0 for a grader with one sample. |

The command prints one JSON object on stdout: `{ "findings": [{ "severity": "...", "summary": "...", "file"?: "...", "line"?: 12, "rule"?: "..." }], "costUsd"?: 0.42 }`. Invalid JSON or a non-zero exit code gives the status `error` and a `note`.

**Unknown verdict.** A grader that cannot judge the diff says so in place of a guess: `{ "findings": [], "verdict": "unknown", "reason": "the diff is cut" }`. The reason is required. The grade is `ok`, has `unknown` (the reason) and has no `flagged`: it is no pass and no fail. A finding is a decision: with one finding or more, the runner drops the unknown. The review graders (`review.mjs`, `review-codex.mjs`) tell the model to answer unknown when the diff is cut or a file that it must read is missing.

| Where | What an unknown grade does |
|---|---|
| Progress line | `review ok, unknown: the diff is cut, 0.04 $` |
| `eval.json`, per config | Not in `graded`. `grades.<name>.unknown` counts it, absent at 0. The summary adds `, 2 unknown`. |
| Samples | An `ok` sample that cannot judge does not vote. `union` flags on one finding. Else, when no more than half of the `ok` samples decide, the grade is unknown. Else `majority` counts the deciding samples only. |
| Campaign report | Not in the flagged share or the findings per run. The cell keeps the count, `unknown`: `unknown 2 vs 1, out of n`. |
| Calibration | The bugs of the case count as missed: a grader that cannot judge finds nothing. A clean case with an unknown grade counts in no clean rate. The report lists the cases: `Unknown: <ids>`. |
| Viewer | The grader row and the campaign cell show the count of unknown grades. | A command over its time limit gives the status `timeout`. The stdout and the stderr go to `runs/<runId>/grade-<name>.log`. The runner removes the clone and the copy of the patch after the grade.

**Blind mode.** A blind grader never gets the config name or the run id: not in its working directory, the path of the patch or the environment. With `"blind": false`, it also gets `EVAL_CONFIG` and `EVAL_RUN_ID`. The clone of a blind grader holds the base commit and the task setup, never the files of the config (its CLAUDE.md, its skills, `remove`, `files`). Every diff is then judged against the same instruction files. A diff that changes a file of the config setup does not apply on the base: its grade has the status `error`. A grader with `"blind": false` gets the clone of the config.

**Samples.** One sample of a model review is noisy: the same diff can get a finding in one sample and none in the next. With `"samples": 3`, the runner runs the command three times per diff and merges the samples to one verdict, `flagged`. The samples of a run share one clone and one grade id. A sample can see the files that an earlier sample wrote in the clone. `EVAL_SAMPLE` tells the samples apart.

- The grade is `ok` when more than half of the samples that ran are `ok`. Else it takes the worst status of its samples: `error`, then `timeout`. With two samples, one `ok` and one `error` give an `error` grade.
- `majority` flags the diff when more than half of the `ok` samples have one finding or more. `union` flags it when one `ok` sample has one finding or more. With two samples and `majority`, one sample with findings does not flag the diff.
- `findings` holds the findings of all samples. Each finding gets `sample`, the index of the sample that gave it.
- `samples` holds one summary per sample: `status`, `findings` (the count), and when known `costUsd`, `durationMs`, `note` and `unknown` (`true` when the sample cannot judge).
- `costUsd` is the sum of the sample costs: a grader with N samples costs N times a grader with one sample.
- The log `grade-<name>.log` holds the output of each sample, after a `[sample <index>]` line.
- The progress line gives the `ok` samples, the verdict and the findings: `[2/6] 3f9a1c2e review ok, 3/3 samples, flagged, 4 findings, 1.62 $`.

**Pattern grader.** No clone and no process. The runner reads the added lines of `diff.patch`. Each `rules` entry gives one finding per added line that its `pattern` matches, in a file that its `paths` matches (default: every file). The finding names the file, the line number in the new file and the trimmed line, 200 characters at most. Each `require` entry gives one finding when no changed file matches its `paths`. A deleted file does not count.

**Budget.** `budget.gradersUsd` caps the cost of the command graders in one pass. The cost of a grade is the `costUsd` that its command prints, 0 when it prints none. The runner checks the cap before each grade and before each sample. It starts one only when the spent cost plus an estimate stays within the cap. The estimate is the median cost of the samples that already ran in the pass, all graders together. It is 0 before the first sample, so the first sample starts when the cap is not reached. A grade that does not start gets the status `budget`. A sample that does not start gets the status `budget` in the summary, and the grade merges the samples that ran. Pattern graders cost nothing.

**Cache.** An `ok` command grade goes to `eval-runner/out/cache/grades/`, except a grade with a sample that the budget stopped. A later pass reuses the whole grade when the diff, the grader, the base commit and the spec folder are the same (and the config, for a grader that is not blind). `samples` and `merge` are part of the grader, but with one sample they do not count: the grade of a grader without them stays valid. A reused grade has `cached: true` and costs nothing. The script of the command does not count: after you change it, pass `--force`.

Each grade has `status` (`ok`, `error`, `timeout`, `budget` or `skipped`), `findings`, and when known `id`, `flagged`, `unknown`, `samples`, `costUsd`, `durationMs`, `note` and `cached`. Every `ok` grade has `flagged` or `unknown`: with one sample, or for a pattern grader, it is `true` when the grade has one finding or more. Per config, `eval.json` adds `grades.<name>`: `graded` (the runs with an `ok` grade), `withFindings` (the flagged runs among them), `findings` and `bySeverity` (over the findings of all samples). With `majority`, a run can have findings and no flag, so the summary can say `0/1 runs with findings, 1 finding`. A grade of an older version has no `flagged`: one finding or more counts it in `withFindings`. The "Comparaison" panel of the viewer shows one row per grader: the runs with findings out of the graded runs.

### Ready-made graders

`eval-runner/graders/` holds three command graders. Point a spec to them with `${EVAL_RUNNER}`, and set their options in the command:

```json
{ "name": "review", "kind": "command", "command": "REVIEW_SECTIONS='## Test rules' node \"${EVAL_RUNNER}/graders/review.mjs\"", "timeoutSec": 900, "blind": true, "description": "An opus review against the review rules." }
```

| Grader | What it does | Options (environment) |
|---|---|---|
| `review.mjs` | One read-only `claude -p` review of the diff against the review rules of the repository. It loads no setting, hook or MCP server of the clone, and it gets no shell and no web tool. It prints the cost of the call. | `REVIEW_MODEL` (default `opus`). `REVIEW_RULES`: where the rules are, in words (default: the "Code Review Rules" section of the root `AGENTS.md`, or `CLAUDE.md`, and the `AGENTS.md` of each folder the diff touches). `REVIEW_SECTIONS`: a comma list of rule headings; each test the diff adds or changes is checked against each one. |
| `review-codex.mjs` | The same review by Codex, in its read-only sandbox: a judge of another model family. It loads your login only: no user config, no MCP server, no project config, no web search. Codex prints no cost, so the grade costs 0 in the budget. | `CODEX_MODEL`, `REVIEW_RULES`, `REVIEW_SECTIONS`. |
| `mutation.mjs` | Stryker mutates the lines the agent added and runs only the tests the agent added or changed. Each mutant that survives, or that no test covers, is a finding. Added source with no agent test gives one `no agent test` finding per file. No model call. It needs a package that runs its tests with vitest and has a Stryker config. It runs the code and the tests of the agent. Set `container: true` to keep that code away from your files: see [Check container](#check-container). | `MUTATION_PACKAGE` (default `.`), `MUTATION_SOURCE` (regex on the path in the package, default `^src/.*\.(ts|js|svelte)$`), `MUTATION_EXCLUDE`, `MUTATION_TEST` (default `\.(test|spec)\.[cm]?[jt]s$`), `MUTATION_STRYKER_CONFIG` (default `stryker.config.json`), `MUTATION_VITE_CONFIG` (default `vite.config.ts`), `MUTATION_TIMEOUT_SEC` (default 900). |

A grader can have a `description`: one sentence for a reader. It is not part of the grade cache key.

#### Review graders in the container

A review grader reads a diff that an agent wrote, with a model and your login. On the host, it reads the files of your machine with its read tools. With `agentContainer`, it runs in the agent image instead (`pnpm eval:image`):

```json
{ "name": "review", "kind": "command", "command": "node \"${EVAL_RUNNER}/graders/review.mjs\"", "timeoutSec": 900, "agentContainer": "claude" }
```

- The clone is mounted read-only at `/work`. The spec folder, the `graders/` folder and the copy of the diff are mounted read-only at their host path, so `${EVAL_RUNNER}` and `EVAL_DIFF` stay valid.
- Each grade gets its own network and proxy. The proxy lets the API of the agent through only (`container/allow.json`). Each grade gets a new private home at `/home/agent`, removed after the grade.
- `"claude"`: the container gets `CLAUDE_CODE_OAUTH_TOKEN` by name, as a [Claude container config](#claude-code-in-the-container). Without the token, `grade.ts` and the run stop with exit code 2 before the first run. `--no-grade` skips the check.
- `"codex"`: the home gets a copy of your Codex `auth.json`, and no Claude token. The sandbox of Codex cannot start in the container: it needs a user namespace. `review-codex.mjs` then runs Codex with `danger-full-access`. The container is the boundary: the clone is read-only, and the network goes to the Codex API only.
- A grader that prints the Claude token, or a value of the Codex `auth.json` copy, gets an error grade: "the grader printed the login token" or "the grader printed the Codex login". The runner replaces the value with `[redacted]` in the grade log and the findings, and does not cache the grade. Renew the login after it (`claude setup-token`, `codex login`).
- The scan cannot see a login that the grader sends to an allowed host. With `"codex"`, the shell of Codex can read the `auth.json` copy.
- The grade key holds the image tag. A grade on the host and a grade in the container have different keys.
- `agentContainer` cannot go with `container` or `passEnv`.

### Calibrate the graders

A grader count tells nothing when the grader is wrong. A calibration measures a grader on cases with a known answer:

- the recall: the seeded bugs that the grader finds, out of all the seeded bugs;
- the false findings: the findings that match no seeded bug, per case;
- the clean cases flagged: a clean case is a correct change with no bug.

```bash
pnpm eval:calibrate <calibration.json> [--case ID]... [--out DIR] [--docker P] [--force]
pnpm eval:calibrate <calibration.json> [--case ID]... --rescore <eval folder>   # no grader call, no cost
```

**Warning:** each case costs one grader call per sample and per grader. Set `budget.gradersUsd` before the first pass.

The calibration file:

```json
{
  "name": "shelf-review",
  "task": { "repo": "toy-repo", "base": "main" },
  "graders": [{ "name": "review-haiku", "kind": "command", "command": "REVIEW_MODEL=haiku node \"${EVAL_RUNNER}/graders/review.mjs\"", "samples": 3 }],
  "budget": { "gradersUsd": 1 },
  "tolerance": 3,
  "cases": [
    { "id": "page-size-default", "patch": "cases/page-size-default.patch", "bugs": [{ "file": "src/page.js", "line": 6, "note": "one item too many" }] },
    { "id": "clean-rename", "patch": "cases/clean-rename.patch", "bugs": [] }
  ]
}
```

| Field | Meaning |
|---|---|
| `task` | `repo` (relative to the file), `base` (default `HEAD`), and the optional `setup`, `container` and `mirror` of a spec. |
| `graders` | The graders, with the schema of a spec. `${EVAL_RUNNER}` and the other variables of a spec work. |
| `budget.gradersUsd` | Required. The cap of the grader calls of one pass. |
| `tolerance` | The line distance for a match, from 0 to 50. Default 3. |
| `cases[].patch` | A diff at the base, relative to the file. |
| `cases[].bugs` | The answer key: `file`, `line` (in the new file) and an optional `note`. An empty list makes a clean case. |
| `cases[].bugs[].also` | Optional. Other places that name the same bug, each a `file` and a `line`. Use it when the change breaks a caller in another file: a grader can name the cause or the symptom. |

How it works:

- No agent runs. Each case becomes a run of the config `calibration` in an eval folder, `<out>/<timestamp>-<name>/`, with the case patch as `diff.patch`. The default `out` is `eval-runner/out/calibrations`.
- `grade.ts` grades the folder as it grades an eval: new clone, setup, patch, samples, budget, container. A blind grader never sees the case id. The grade cache is `<out>/cache/grades`, so a second pass with the same patches and graders costs nothing. `--force` runs every grader again.
- A finding matches a bug when it names the same file and a line within `tolerance` of the bug line, or of one of its `also` places. A finding with no line matches no bug.
- With samples, a bug is found when more than half of the `ok` samples find it. The false findings of a case are a mean over its `ok` samples. A clean case follows the merged verdict of the grader (`merge`).
- A case whose grade is not `ok` counts in no rate. The output lists it under "Not graded".
- Each rate has a 95 % Wilson interval. With fewer than 30 bugs, the output says that the interval is wide.
- The output: one block per grader, then one line per case. `calibration.json` (schema `eval-runner/calibration/v1`) goes next to `eval.json`, with the score of each case.
- `--rescore <eval folder>` scores the grades of an earlier pass again with the current answer key. It calls no grader. It writes `calibration-rescore.json` next to `eval.json` and keeps `calibration.json`. A case whose patch changed since the pass is stale: the output lists it, and it counts in no rate. A new base commit makes every grade stale: the command stops with exit 2.
- `--case ID` keeps only the case with this id. Give it once per case. Use it to grade again the cases whose patch changed: the cost is these cases only. An unknown id stops the command with exit 2.
- Exit codes: 0 done, 1 a grade has the status `error`, 2 an invalid file or option.

**Example set.** `eval-runner/examples/calibration/` holds a small invented library (`toy/`), 8 patches that each seed one bug and 4 clean patches. The library has review rules in its `AGENTS.md`. Build its git repository first, then calibrate:

```bash
node eval-runner/examples/make-calibration-toy.ts   # writes eval-runner/examples/calibration/toy-repo (ignored by git)
pnpm eval:calibrate eval-runner/examples/calibration/calibration.json
```

The example runs `review.mjs` on haiku and `review-codex.mjs`, 3 samples each: 12 cases x 3 samples = 36 calls per grader, 72 in all. Codex prints no cost, so only the haiku calls count in the budget.

**Hard set.** `eval-runner/examples/calibration-hard/` holds a bigger invented billing library (`toy/`, about 1500 lines with its tests), 28 patches that seed 32 bugs and 9 clean patches. The bugs are subtle: an off-by-one at a boundary, a local-time date, a float key, a missing `await`, a race, a swallowed error, a shared default that changes. Some bugs hide in a large rename, some break a caller in another file, and 4 cases hold 2 bugs. The clean patches look suspicious or rewrite a lot of code. The first set is a smoke test: both graders found 8 of 8 bugs on it, so it cannot tell two graders apart. Use the hard set to compare graders or to measure a change to a grader prompt. It costs 3 times as much: 37 cases x 3 samples x 2 graders = 222 calls.

The first pass on the hard set found a fault in the set itself. The graders flagged 6 of the 10 clean patches, and each remark was a real defect: a 402 that the fetch throws ran again, a float tie in `allocate`, a public field renamed, `Date.UTC` read the years 0 to 99 as 1900 to 1999, a missing label printed as "undefined", a `BigInt` id broke an error message. The clean patches now keep the base behavior, and a test holds each of the 6 behaviors. Two keys were too strict: a grader named the caller or the loop in place of the changed line. They now have `also` places. A second and a third pass found more real defects in the fixed clean patches. The clean `allocate` patch is gone: codex kept finding real float faults above 2^53 cents. Before you read a grader remark on a clean case as a false finding, try it on the code.

```bash
node eval-runner/examples/make-calibration-toy.ts --set calibration-hard
pnpm eval:calibrate eval-runner/examples/calibration-hard/calibration.json
```

### Label grader output by hand

A calibration measures a grader on seeded bugs. A real eval has no answer key: you give it. Design: `docs/superpowers/specs/2026-12-10-human-labels-design.md`.

1. Pick the runs to label (optional, recommended for 20 runs or more):

```bash
pnpm eval:agreement eval-runner/out/<eval or campaign folder> --pick 30 [--seed 1]
```

   The command writes `label-queue.json` in that folder. It takes every run where two graders give different verdicts (the "disagreement" stratum), then a draw of the other runs, one run of each eval and config in turn (the "random" stratum). It leaves out a run that did not end ok, a run with an empty diff and a run with no grader verdict, and prints the count of each. The same seed gives the same queue. The queue is shuffled: its order does not tell the stratum. The command does not replace a queue that exists unless you add `--force`.
2. Start the viewer: `pnpm serve`. Open an eval of the queue. The "Correcteurs" panel shows one row per run. With a queue, it shows only the runs of the queue, with their place (`4/30`), and a link to the next run to label.
3. For each run, open the diff, then judge each finding of the graders. Is the finding relevant, that is, does it deserve an action? Click "pertinent". If it does not, choose the reason in the list: a case too rare, a theoretical case that only a bot or an agent triggers, a false finding, an off-topic finding or a matter of taste, or no reason. "tout : pas pertinent" marks every finding of one grader that has no label yet. Type a note if you want one (200 characters at most). Click the pressed button again, or choose the empty line of the list, to delete the label. A run is complete when every finding has a label. It is "à signaler" when one finding is relevant. The stratum of the run shows when the run is complete.
4. Label in sessions of 10 runs. A run can hold many findings: count them before a session.
5. Measure the agreement:

```bash
pnpm eval:agreement eval-runner/out/<eval or campaign folder> [--json]
```

For each grader, the command gives:

| Value | Meaning |
|---|---|
| relevant findings | The findings that you marked relevant, out of the labelled findings, with a 95 % Wilson interval |
| not relevant | The other findings, by reason: rare, theoretical, false, off-topic, no reason |
| run to report | On the complete runs: the verdict of the grader (`flagged`) against your flag (a relevant finding of any grader), and Cohen's kappa with a 95 % interval |
| still to label | The runs with a finding of this grader that has no label yet |

You judge only the findings that the graders raise. A defect that no grader raised is not counted: the report measures how relevant the findings are, not what the graders miss.

- On a campaign folder, the command adds up the labels of its evals. With a queue, the run table counts only the "random" stratum: the disagreement runs are chosen on purpose and would lower the kappa. For the "disagreement" stratum, the command gives per grader the complete runs where its verdict is your flag. It counts apart the complete runs outside the queue.
- The first version asked one blind verdict per run ("défaut réel" or "pas de défaut"). The command still reads these labels and reports them apart, under "Old run labels". The panel no longer writes them.
- The labels go to `labels.json` in the eval folder. A label holds ids, a verdict, a date and your note. It holds no transcript text and no finding text.
- With fewer than 30 complete runs, the interval of the kappa is wide. When the grader and you each gave one verdict only, the kappa has no value.
- Only the page of this server can write a label: the route checks the token of the page, and it writes only `labels.json` in a folder of `eval-runner/out` that holds an `eval.json`.

### Measure a change to a CLAUDE.md, an AGENTS.md or a skill

`pnpm eval:diff <spec.json> --file <path> [--config <name>] [--runs 3] [--max-runs 10]` runs the task of the spec twice per round: `before` gets the file as it is at `HEAD`, `after` gets the working tree. Both start from the first config of the spec (or `--config`).

- A file (`CLAUDE.md`, `AGENTS.md`) of the task repository becomes the CLAUDE.md of the clone. A CLAUDE.md from outside the task repository (`~/.claude/CLAUDE.md`) is a user CLAUDE.md: for a Claude config it becomes `userClaudeMd` and keeps the CLAUDE.md of the project, as in a real session. A directory is a skill: it replaces the skill of the config with the same directory name.
- Verdict: `same` when the pass counts are equal, `better` or `worse` when the gap is half the runs or more, `borderline` otherwise. A borderline result gets more runs (3, then 6, then 10). The cache reuses the earlier runs, so a round pays only for the new ones.
- A metric is flagged when its median after the change is outside the range of the `before` runs and the gap is more than 10 % of the `before` median (and more than 0.01 $ for a cost, 0.02 for a share, 1 s for a duration).
- For a skill, the report also lists how many times the skill loaded in each run. A skill that never loads cannot help.
- The report goes to `diff.json` in the eval directory. It informs; it does not block anything.

`--before <path>` replaces the version at `HEAD` with a saved copy: of the file, or of the skill directory under the same directory name. Use it for a file outside git, such as `~/.claude/CLAUDE.md`.

### Watch your instruction files

`pnpm eval:watch` lists the watched instruction files that changed since their last measure, and the most that each measure can cost. It spends nothing. `~/.claude` is no git repository, so the version before a change is the copy that the last measure kept, not `HEAD`.

The list is `eval-runner/out/watch.json` (gitignored, `--watch` names another). Each entry names the file and the spec of a task that measures it:

```json
{ "watch": [{ "file": "~/.claude/skills/tidy", "spec": "suites/tidy.json", "config": "sonnet", "runs": 3, "maxRuns": 6 }] }
```

- `file`: a CLAUDE.md, an AGENTS.md or a skill directory. `~` is your home. A relative path starts from the folder of the list, as `spec` does.
- `config`, `runs` (default 3) and `maxRuns` (default 10) go to `eval:diff`. The most a measure costs is both sides at `maxRuns` runs, at the `perRunUsd` of the spec.
- `--run` measures each change with `eval:diff --before <copy>`. Then the new version becomes the copy, with the verdict. A measure that does not finish keeps the old copy. A file that was never measured gets its first copy, with no measure and no spend. `--only <name>` limits the run to the names that the list prints.
- `--status-line` prints one line when a watched file changed, and nothing otherwise, never an error. It is made for a `SessionStart` hook. The plain output of a `SessionStart` hook goes to the model, not to you: wrap the line in a `systemMessage` to see it.

  ```json
  { "matcher": "startup|resume", "hooks": [{ "type": "command", "timeout": 10, "command": "node <repo>/eval-runner/watch.ts --status-line 2>/dev/null | jq -Rsc 'select(length > 0) | {systemMessage: rtrimstr(\"\\n\")}' 2>/dev/null || true" }] }
  ```
- The copies and the verdicts are in `eval-runner/out/watch/`.
- A measure says something only when the task needs the skill. For a skill, the report lists how many times the skill loaded in each run.

### Mine tasks from your sessions

`pnpm eval:mine [--days 30] [--projects <regex>] [--out <file>]` reads your local Claude Code sessions and writes candidate tasks to `eval-runner/out/candidates.json` (gitignored). A task is a candidate when:

- its last check after the last edit passed;
- its working directory is a git repository that still exists;
- a commit was made between the prompt and 10 minutes after the next prompt (the solution);
- the hidden tests are the test files of the solution that the check names, by path or by file name. When the check names none, the task must be one commit with at most 5 test files, and they all become hidden tests.

Each candidate holds a spec draft: the base is the parent of the first commit of the task, the prompt is the prompt of the task, `hiddenTests` are the test files of the solution, and the acceptance command is the last check, with the repository path replaced by `.`. `review: true` means the command still names an absolute path. To accept a candidate, copy its `spec` into a spec file, set the configs, and read the prompt and the command. The file holds your prompts: it stays on your machine. Runs of the eval runner are skipped.

### Configuration fields

A field that is absent keeps the CLI default.

| Field | Maps to |
|---|---|
| `model` | `--model <value>` |
| `effort` | `--effort <level>`: `low`, `medium`, `high`, `xhigh` or `max`. Unset: Claude Code in print mode sends `medium` (see `output_config.effort` in the transcript). Codex takes `-c model_reasoning_effort="<level>"`, from `low` to `xhigh`. opencode has no flag: name a variant in the model, `provider/model#variant`. The effort is part of the route of the routing table: `claude/sonnet@high` |
| `claudeMd` (`{ "text" }` or `{ "file" }`) | `CLAUDE.md` of the clone, committed in the setup commit |
| `userClaudeMd` (`{ "text" }` or `{ "file" }`) | plays your `~/.claude/CLAUDE.md`. The runs read no user memory (`--setting-sources project,local`), so it becomes `CLAUDE.local.md` in the clone: Claude Code reads it with the `CLAUDE.md` of the project. Claude Code only |
| `remove` (paths) | paths of the task repository deleted from the clone before the setup commit, for every agent: `["AGENTS.md", ".claude"]` measures a repository without the harness its team commits. A relative path inside the clone, outside `.git` |
| `files` (path → `{ "text" }` or `{ "file" }`) | files written into the clone before the setup commit, for every agent: `{ "AGENTS.md": { "file": "AGENTS.lite.md" } }` measures a variant of a committed instruction file. The file keeps its path, so it does not mask the instruction files of other directories as a `claudeMd` would. Same path rule as `remove` |
| `edits` (array) | pattern edits of the files of the clone, in order, after `remove` and `files` and before the setup commit, for every agent. One config serves every base commit. See [Edit an instruction file by pattern](#edit-an-instruction-file-by-pattern) |
| `appendSystemPrompt` | `--append-system-prompt <value>` |
| `settings` (object or file) | `<run>/settings.json`, passed as `--settings`. Put hooks here. |
| `skills` (directories) | Copied to `.claude/skills/<name>/` in the clone, committed in the setup commit |
| `plugins` (directories) | `--plugin-dir <path>`, one per entry |
| `permissionMode` | `--permission-mode`. One of `acceptEdits`, `auto`, `dontAsk`, `plan`. Default `auto`. `bypassPermissions` is refused. |
| `allowedTools`, `disallowedTools` | `--allowedTools`, `--disallowedTools` |
| `mcpConfig` (object or file) | `--mcp-config <path> --strict-mcp-config`. Without it, the runner passes an empty strict config. |
| `bare` | `--bare`. It needs `ANTHROPIC_API_KEY`. Default false. |
| `sandbox` | Turns on the Bash sandbox of Claude Code. The runner merges `sandbox.enabled`, `failIfUnavailable: true`, `allowUnsandboxedCommands: false` and an empty `excludedCommands` into `<run>/settings.json`, over the `settings` of the config. Default false. |

The runner always adds `-p` (prompt on stdin), `--output-format json`, `--session-id`, `--max-budget-usd`, `--permission-prompts none`, `--setting-sources project,local` and `--disallowedTools "Bash(git push:*)"`. The `--setting-sources` flag keeps your user hooks and plugins out of every configuration.

### Edit an instruction file by pattern

A `files` entry replaces a whole file. To measure a variant of an AGENTS.md on three base commits, you need three copies. An entry of `edits` changes the file of each base, so one config serves every base:

```json
{ "name": "verify2", "edits": [{ "file": "AGENTS.md", "replace": "^Frequent commands: .*$", "flags": "m", "with": "Verify in this order. …" }] }
```

Each edit names a `file`: a relative path inside the clone, outside `.git`, as for `files`. It has one of these kinds:

| Kind | Fields | Effect |
|---|---|---|
| `replace` | `replace` (a JavaScript regular expression), `with`, `flags`, `count` | Replaces each match with `with`. `with` takes `$1` and `$&` as `String.replace` does; write `$$` for a `$`. `flags` is a combination of `m`, `s` and `i`. The pattern must match exactly `count` times (default 1). |
| `removeSection` | `removeSection` (a heading), `pointer` | Deletes a Markdown section. With `pointer`, that line takes the place of the section. |
| `moveSection` | `moveSection` (a heading), `after` or `before` (a heading), `pointer` | Moves a section to just after the `after` section (after its subsections) or to just before the `before` section. With `pointer`, that line stays at the old place. |
| `append`, `prepend` | `append` or `prepend` (a text), `create` | Adds the text at the end or at the start of the file, as it is: start the text with a newline when the file needs one. With `create: true`, a missing file is created. |

- A heading is the text of a heading (`Code Review Rules`), its full line (`## Code Review Rules`), or a regular expression on its line, written `/^## Code/`. A line in a code fence is no heading.
- A section starts at its heading and stops at the next heading of the same or a higher level, so it holds its subsections. The blank lines and the `---` rule at its end go with it. A pointer keeps them in place, so the rule still separates the pointer from the next section.
- The edits apply in order. An edit sees the text that `files` wrote, and the text of the edits before it. The runner writes `claudeMd`, `userClaudeMd` and `skills` after the edits, so the spec refuses an edit of those files.

> **Warning:** an edit that does not apply is an error: a pattern that matches 0 times or more than `count`, a missing or ambiguous heading, a target heading inside the moved section, an edit that changes nothing, or a missing file without `create`. A silent no-op would measure the base under the name of the variant. The runs of that config end with status `error` before the agent starts, and they spend nothing. The note names the edit, the file and the reason: `edits[0] AGENTS.md: the pattern matches 0 times, expected 1`.

The run cache keys an edited config by the text that its edits give at the base, not by the rules. Two rules that give the same text share the cached runs. The same rule on a base with another text runs again.

Each eval keeps the diff of the edited files in `configs/<config>/<base>/edits.patch`: from the text before the edits (the base commit, after `remove` and `files`) to the text after them, and `eval.json` names it in `configs[].editsPatch`. The "Évaluations" view shows it per config in the "Variantes" panel.

Check a variant before you pay for it:

```sh
pnpm eval:edits <spec.json> [--config <name>] [--write <dir>]
```

It prints the diff that the edits of each config give at `task.base`, with no clone and no agent. `--write` also writes each edited file to `<dir>/<config>/<path>`. Exit codes: 0 every edit applies, 1 an edit fails, 2 invalid spec or arguments. `--dry-run` of the runner lists the edited files of each config, or the error.

### Other agents: Codex and opencode

Set `agent` in a config: `claude` (the default), `codex`, `opencode` or `grok`. The other agents print JSON events. The runner turns them into a transcript in the Claude Code format, so the same pipeline scores every agent. The run folder keeps the raw events in `events.jsonl`.

| | Codex | opencode |
|---|---|---|
| Command | `codex exec --json --sandbox workspace-write --ephemeral --ignore-rules --skip-git-repo-check -`, prompt on stdin | opencode 1: `opencode run --format json --auto --pure --dir <clone> --model <model> -- <prompt>`. opencode 2 has no `--pure` and no `--dir`: `opencode --standalone run --format json --auto --model <model> -- <prompt>`, in the clone. `--standalone` gives the run a private server: without it, the run goes to a shared background service, which another config folder may have started. The runner picks the form from `opencode --version`. `model` is required: without it, opencode takes your last model from `~/.local/state/opencode/model.json`. |
| `claudeMd` | written as `AGENTS.md` | written as `AGENTS.md` |
| User config kept out | A new `CODEX_HOME` (mode 0700) that holds only a copy of `auth.json`. Without it, Codex reads `~/.codex/AGENTS.md` and what it points to. | An empty `XDG_CONFIG_HOME`, `OPENCODE_DISABLE_CLAUDE_CODE=1` (no `~/.claude/CLAUDE.md`, no Claude Code skills) and `--pure` (no plugins) on opencode 1. On opencode 2, the empty config folder holds no plugin. On opencode 2, `OPENCODE_CONFIG_CONTENT` also denies the web search tool: opencode 2 opens a form before its first web search, and a run cannot answer it. |
| Sandbox | Always `workspace-write`: the shell writes only in the clone, with no network. `sandbox: false` is refused. | None. Set `container: true`, or `sandbox: false` to accept it. |
| Cost | Codex prints tokens, not dollars. Set `price` in the config (`{ "input", "output", "cacheRead" }`, dollars for one million tokens, `cacheRead` a multiple of `input`). Without it, the run has no cost and a note. | The sum of the `cost` of each step. opencode 2 reports 0 for an `opencode-go` model, though the steps bill tokens: the run then has no cost and a note, and the eval budget counts `perRunUsd` for it. |
| Budget | No dollar cap per run: only `task.timeoutSec` bounds a run. | Same. |

The Claude Code fields (`appendSystemPrompt`, `settings`, `skills`, `plugins`, `permissionMode`, `allowedTools`, `disallowedTools`, `mcpConfig`, `bare`) are refused for the other agents.

#### Grok (experimental)

Set `agent: "grok"`. The runner was checked with a fake `grok` and with the argument check of Grok 1.0.88. No paid run has proved it yet.

- **Command:** `grok --prompt-file <home>/prompt.md --output-format streaming-json --cwd <clone> --always-approve --sandbox workspace --no-auto-update -s <session id>`, plus `--model` and `--effort` when the config sets them. A headless Grok refuses each tool call that needs an approval, so the runner approves them all. The `workspace` profile lets the agent write only in the clone, its Grok home and the temp folders. On macOS it does not block the network.
- **User config kept out:** Grok reads the Claude Code, Cursor, Codex and `~/.agents` folders of the home: `CLAUDE.md`, skills, plugins with their hooks, and MCP servers. `grok inspect` still listed them with its compat switches off. So the agent gets a new `HOME` (mode 0700), with `GROK_HOME` in it. It holds a copy of `auth.json` and of the built-in skills, and a `requirements.toml`. The agent also gets no `~/.gitconfig` and no `~/.npmrc`. The other agents keep your `HOME`.
- **Harness of the project:** Grok leaves out the project files of a folder that it does not trust, and it trusts no clone. The runner sets `GROK_FOLDER_TRUST=0`, so Grok reads the `AGENTS.md`, `CLAUDE.md`, `.claude` and `.agents` skills and `.claude` hooks of the clone. `claudeMd` is written as `AGENTS.md`. The `requirements.toml` sets `allow_managed_mcp_servers_only`: no MCP server of the clone starts (`.mcp.json`, `.grok`, `.cursor`), as Claude Code in print mode starts no project server that nobody approved. Run Grok only on a repository that you trust: its hooks run.
- **Login check:** before the first Grok run, the runner runs `grok models`. If it fails, the eval stops with exit code 1 and asks for `grok login`. The dry run checks it too. An expired login would otherwise fail each run in a second, with "Not signed in".
- **Steps:** the runner reads the session that Grok writes in its home (`updates.jsonl`), with the reader of the viewer. One request per turn, as in the viewer.
- **Outcome:** Grok exits with 0 after a refused tool call. The runner reads the last line: `end` with the stop reason `end_turn` is a success. Another stop reason, an `error` line or no `end` is an error.
- **Cost:** the `total_cost_usd` of `end`. A cost that Grok marks as partial or incomplete is unknown. The budget then counts `perRunUsd` for the run.
- `container: true`, `sandbox: false` and `price` are refused.

- **Files of a run:** `events.jsonl` (the stream) and `grok-updates.jsonl` (the session that Grok wrote, before the home goes).

> **Caution:** the copy of `auth.json` is a real login. Grok can refresh the token in the copy. If the server then refuses the old token, run `grok login` again. A runner killed with SIGKILL leaves its `eval-runner-grok-*` folder, login included, in the temp folder: remove it.

> **Warning:** opencode outside a container has no sandbox. Its shell runs as your user and can write anywhere. The runner checks `git status` of the source repository after each run and stops the eval when it changed. Use `container: true`, or use opencode only on a task you trust.

opencode works in `$PWD`, not in the working directory of its process. A first trial without `--dir` sent it into the source repository, where it edited two files. The runner now passes `--dir <clone>` and sets `PWD` to the clone for every agent.

### Container

With `container: true`, a Claude Code, Codex or opencode config runs its agent in Docker. Build the image first:

```sh
pnpm eval:image   # docker build -t eval-runner-agents:<hash of the Dockerfile> eval-runner/container
pnpm eval:image --latest   # first write the last published codex, Claude Code and opencode versions in the Dockerfile
```

The Dockerfile names the CLI versions, because they are part of the cache key: a new version gives a new tag, so the runs of the old version are never reused. `--latest` reads them with `pnpm view` (`@openai/codex`, `@anthropic-ai/claude-code`, and `@opencode/cli`, where opencode 2 is published; `opencode-ai` stops at 1.x). The runner picks the options of opencode from `OPENCODE_VERSION`. pnpm stays at the `packageManager` version of the task repos: another version would fetch that one at start, and the proxy refuses the registry.

The image (`eval-runner/container/Dockerfile`) pins Node and the CLI versions. Its tag is the hash of the Dockerfile, and it is the CLI version in the cache key. The runner refuses to start when the image is missing.

Each run gets:

- `docker run --rm --init --user <your uid>:<your gid> --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 4g --cpus 2`.
- Two mounts and nothing else from the host: the clone at `/work`, and a new private home at `/home/agent` that holds only a copy of the `auth.json` of the agent. For Claude Code, the home starts empty.
- A network filter. The agent container joins an `--internal` Docker network, with no route out. A proxy container (`container/proxy.ts`, from the same image) joins that network and the default one. It opens a `CONNECT` tunnel to port 443 of an allowed host, and refuses everything else: other hosts, other ports, IP addresses, plain HTTP. The agent gets `HTTPS_PROXY`. A CLI that ignores it gets no network at all.
- The allowed hosts: the defaults of the agent in `container/allow.json` (codex: `chatgpt.com`, `api.openai.com`, `auth.openai.com`; opencode: `opencode.ai`, `models.opencode.ai`; claude: `api.anthropic.com`), and the `containerAllow` hosts of the config (a name, or `*.domain`). The npm registry is not in the defaults: the setup command installs the dependencies on the host.
- `network.log` in the run folder: one JSON line per decision of the proxy. The record lists the refused targets in `blockedHosts`.
- The variables of the agent, passed by name (`-e NAME`): no value shows in the argv or the process list. `containerEnv` adds host variables by name, for a login that the auth file does not hold.
- Codex runs with `--sandbox danger-full-access`: the container is the boundary. Its own sandbox (bwrap) cannot create a namespace in an unprivileged container, and every command failed with it.
- After the run, `docker rm --force <name>`: a killed `docker run` client leaves its container running.

A probe checked the boundary: in the container, `touch /escape-test` fails with "permission denied" and `/Users` does not exist.

#### Claude Code in the container

The login of Claude Code on a Mac is in the keychain, which a Linux container cannot read. A Claude config with `container: true` logs in with a token of your subscription instead.

1. Run `claude setup-token` once. It opens your browser and prints a token that is valid for one year.
2. Keep the token in a file that only you can read, for example `~/.config/eval-runner/claude-oauth-token` (mode 600).
3. Give the token to one command only: `CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.config/eval-runner/claude-oauth-token)" pnpm eval <spec.json>`.
4. For the campaign launcher of the viewer, give the token to the server: `CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.config/eval-runner/claude-oauth-token)" pnpm serve`. The server passes it to the campaign it starts. Without it, the plan of the launcher refuses a campaign with a Claude container config and shows the message below.

> **Warning:** Do not export `CLAUDE_CODE_OAUTH_TOKEN` in your shell profile. Every `claude` on your Mac would then log in with the token instead of your usual login, this session included.

What the runner does:

- With no token (or a value of fewer than 20 characters), the run and the dry run stop with exit code 2. A Claude container config never falls back to this machine.
- The runner reads the variable at start, then removes it from its own environment. A host agent and a host grader never see it. The `docker run` of a Claude container config gets it by name (`-e CLAUDE_CODE_OAUTH_TOKEN`).
- The container sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1`. A paid probe (Claude Code 2.1.337) reached `api.anthropic.com` only.
- `--settings` and `--mcp-config` name files in the private home (`/home/agent/settings.json`, `/home/agent/mcp.json`). A copy stays in the run folder.
- The transcript comes from `/home/agent/.claude/projects/-work/<session id>.jsonl`, before the home goes.
- `sandbox: true` is refused: the container is the boundary, and the Linux sandbox of Claude Code needs bubblewrap, which an unprivileged container does not give. `plugins` is refused: a plugin folder is on the host.
- The hooks and skills of the clone run in the container. A hook that needs a tool of the host fails there. `EVAL_COST_LOG` is not given.
- The cache key holds the image tag, so the Claude Code version of the image. A host run of the same config has another key. Compare a host run and a container run only under two config names.

The agent shell sees the token, so a run can write it. After the run, the runner looks for the token value in stdout, stderr, the transcript and its subagents, `diff.patch` and the full patch of a check container. It replaces each copy with `[redacted]` before it saves the file. Such a run is an error: "the run wrote the login token (<files>): the token is redacted and the check did not run". The graders read the redacted diff. Renew the token after such a run: `claude setup-token` again.

The scan cannot see a token that the agent sends to an allowed host. The allow list holds the Anthropic API only.

Limits:

- The filter reads the host name of the `CONNECT` request, not the TLS stream: domain fronting through an allowed host stays possible.
- The gateway of the internal network is the Docker VM: from the agent container, a port that another container publishes (`docker run -p`) is reachable. Services of the Mac itself are not.
- opencode keeps its valid key in its background service, and `auth.json` can hold an expired key (`401 This API key has expired` in the container). Export `OPENCODE_GO_API_KEY` or `OPENCODE_API_KEY` on the host (the first that is set wins): the container then gets an `opencode.json` that reads the key from this variable, the variable by name, and no `auth.json`.
- The acceptance command runs on the host, in the clone, unless the task has a [check container](#check-container).

Gemini CLI is not supported: a personal Google account gets `IneligibleTierError` in headless mode, and it needs a paid API key.

### Environment of the checks

The acceptance command and the command graders run code that an agent wrote, or read it. They get a short list of host variables and not your whole environment:

- `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TMPDIR`, `TERM`, `CI`;
- the paths of the toolchains: `NVM_DIR`, `PNPM_HOME`, `VOLTA_HOME`, `ASDF_DATA_DIR`, `MISE_DATA_DIR`, `COREPACK_HOME`, `JAVA_HOME`;
- the address of Docker: `DOCKER_HOST`, `DOCKER_CONTEXT`.

`passEnv` names more variables. A grader that reads its login from a variable needs it, for example `"passEnv": ["ANTHROPIC_API_KEY"]` or `["CODEX_HOME"]`. A name that is not set is skipped. The options of the ready-made graders (`REVIEW_MODEL`, `MUTATION_PACKAGE` and others) go in the command, or in `passEnv` to read them from your shell. The setup command and the agents keep the whole environment.

This protects variables only. Without a check container, the command still reads the files of your home folder. An older result that ran with the whole environment stays in the cache: the key never held the environment.

### Check container

```json
"container": {
	"image": "my-app-check:1",
	"memory": "4g",
	"cpus": 2,
	"env": { "CI": "true", "pnpm_config_verify_deps_before_run": "false" },
	"setup": { "command": "pnpm install --force --frozen-lockfile", "timeoutSec": 600 }
}
```

With `task.container`, the acceptance command runs in a Docker container. A command grader with `container: true` does too. The other graders stay on the host.

The container has:

- no network, no capability, a read-only root, and the limits `memory` and `cpus`;
- the clone at `/work`, and the spec folder at its own path, read-only. A grader also gets `eval-runner/graders/` and the copy of the diff, read-only;
- `/tmp` and `HOME=/home/agent`, both empty;
- the `EVAL_*` variables and `env`. No variable of the host: `passEnv` is an error here. `env` cannot set `PATH`, `HOME`, `EVAL_*` or `DOCKER_*`.

Rules:

- You build the image, with the Node and the package manager of the task repository. The runner never builds or pulls it. The runner stops before the first agent when the image is missing or Docker does not answer, also with `--dry-run`. It never falls back to the host.
- The id of the image is part of the cache key. A rebuilt image gives new runs, and a campaign does not resume with another image.
- The check uses a new clone: the base, the setup, the saved diff, the hidden tests. So the agent leaves nothing else for it, and a run costs one more setup. `setup` replaces `task.setup` for this clone. It runs on the host with the network, before the diff.
- Files that git ignores and that the agent made do not reach the check.
- `acceptance.infra` with a `note` means that the clone or the container could not be made: the setup failed, the diff does not give the same change, a file is a hard link, or Docker refused. Such a run says nothing about the agent, and the routing table leaves it out.
- A run keeps a whole patch, binary content included, until its check ends. `diff.patch` has no binary content, so `recheck` refuses a run with a binary file, and a command grader gives an error for it.
- A diff that adds a package fails its check, because the check has no network. The `note` names the manifest.
- A check that fails with no counted test has a `note`: the image can be wrong, for example another pnpm than the one of the base commit. The result stays a failure. A check that is not a test run gets this note too.
- A spec folder that holds your home folder or the temporary folder is an error. The container can read the other files of the spec folder.

The setup must not hard link files of a package store into the clone: code in the container could change the store. The runner refuses such a clone. With pnpm, use `--package-import-method=clone-or-copy`.

With pnpm on macOS, two things matter. The clone needs the Linux binaries: `pnpm install --force` installs the binaries of every platform. And `pnpm exec` can start an install, which hangs without a network: set `pnpm_config_verify_deps_before_run` to `false` in `env`, and in the setup command too.

Check the boundary on your machine: `EVAL_DOCKER_TEST_IMAGE=<image> node --test eval-runner/check-container.docker.test.ts`.

Limits: a Docker or kernel escape, and code that forges the result of its own check. The setup command, a Claude agent without `container: true` and the graders without `container` or `agentContainer` run on the host.

### Setup command

`task.setup` (`{ "command", "timeoutSec" }`, default 600 s) runs in the clone after the setup commit and before the agent, for example `pnpm install --frozen-lockfile`. Its output goes to `setup.log`. A failed setup makes the run an error. The diff uses the git dir of the runner, which has no `info/exclude`: only a committed `.gitignore` keeps the installed files out of the diff. In a container, the agent sees dependencies that were installed on the host: a native module built for macOS does not load in the Linux container. With pnpm, install the binaries of both platforms: `pnpm install --frozen-lockfile --os current --os linux --cpu current --cpu arm64 --libc current --libc glibc` (on a new clone; an existing `node_modules` stays as it is). The image has `pnpm`, because the proxy lets no package registry through. The setup command is part of the cache key.

### Services

`task.services` lists the containers that run while the agent works, for example the database of the tests. Each run gets its own, after the setup and before the agent. They go before the diff and the acceptance check, so the check keeps its own environment.

```json
"services": [{
	"name": "db",
	"image": "postgres:17",
	"port": 5432,
	"env": { "POSTGRES_PASSWORD": "test", "POSTGRES_DB": "app_test" },
	"tmpfs": ["/var/lib/postgresql/data", "/var/run/postgresql", "/tmp"],
	"capAdd": ["CHOWN", "SETUID", "SETGID", "FOWNER", "DAC_OVERRIDE"],
	"ready": ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
	"agentEnv": { "TEST_DATABASE_URL": "postgres://postgres:test@${host}:${port}/app_test" }
}]
```

- The agent can run commands in a service: a Postgres superuser can, with `COPY ... FROM PROGRAM`. So the service container gets the limits of the proxy: no capability but those of `capAdd`, `no-new-privileges`, a read-only root (`tmpfs` lists where it writes), and, on the run network, no DNS (the Docker daemon resolves names on the host). `capAdd` refuses `ALL`, `SYS_ADMIN` and `NET_ADMIN`. The official `postgres` image needs `["CHOWN", "SETUID", "SETGID", "FOWNER", "DAC_OVERRIDE"]` and the tmpfs `/var/lib/postgresql/data`, `/var/run/postgresql` and `/tmp`.
- A host agent reaches the service on `127.0.0.1`, at a port that Docker picks. Nothing listens on another address of the host.
- A container agent reaches it on the internal network of the run, by its `name`, at its own `port`. The name is in `NO_PROXY`, and nothing is published on the host.
- `ready` runs in the service container (`docker exec`) once a second, for 60 s at most. A service that does not answer makes the run an error before the agent starts, and the routing table leaves it out.
- `agentEnv` cannot set a variable of the runner (`PATH`, `HOME`, the proxy variables and others). `${host}` and `${port}` are the address of the service as the agent reaches it.
- A Codex agent on the host cannot reach a service: its sandbox has no network, `localhost` included. Use `container: true`.
- The services are part of the cache key.

### Routing table

`pnpm eval:matrix` reads every `eval.json` of the output folder and prints, per task category, the pass rate, the median cost and the median time of each route (agent and model). It writes `matrix.json` and `matrix.md` next to the evals.

```sh
pnpm eval:matrix --exclude <evalId>,<evalId>/<runId>   # leave out an eval, or one run known to be wrong
```

- **Category.** `task.category` in the spec, free text. Use the classes of `~/.claude/model-matrix.md` (`fast`, `implementation`, `strong`): the report then prints the route that the matrix gives to that class next to the proposal. The category is not part of the cache key.
- **Task.** The base commit, the prompt and the acceptance command. A spec with `base: HEAD` gives a new task each time the branch moves: pin the base of a suite task to a commit.
- **Route.** `agent/model`. A config that changes what the agent is told (`claudeMd`, `userClaudeMd`, `remove`, `files`, `appendSystemPrompt`, `skills`, `plugins`) is an experiment, not a route: it is left out. A run with status `error` and no billed token is left out too: the runner or the CLI start failed, and the agent never worked. An `error` after the agent worked (it stopped partway) and a `timeout` count as failures, even when the check passes. A run reused from the cache counts once.
- **Tests passed.** When the acceptance command is a test run (vitest, node:test or jest), the runner records how many tests passed in `acceptance.tests`. The column gives the mean share per task, then the mean of the tasks, so each task weighs the same. It tells a near miss (19 tests of 21) from a run that missed the task (10 of 21), where the pass rate sees two failures. It does not change the proposal.
- **Proposal.** Among the routes with 3 runs or more, the cheapest one whose pass rate is within one run of the best. A route with no cost (Codex without `price`) comes last.
- **Tasks that tell no route apart.** Two routes or more ran the task, and all pass or all fail. Such a task costs runs and moves no proposal. When no task of a category tells the routes apart, the report says that the cost decides alone.

The report never edits `~/.claude/model-matrix.md`.

### Campaign

A campaign runs several tasks (specs) under several configs, with one budget and one reference config. It then reports each difference to the reference with its uncertainty. Use it in place of a shell loop over specs and tables that you paste together.

```sh
pnpm eval:campaign campaign.json --dry-run      # print the planned runs and the maximum spend. Starts no agent.
pnpm eval:campaign campaign.json                # real run: it starts the agents and costs money
pnpm eval:campaign campaign.json --resume eval-runner/out/campaigns/<id>   # run what is missing or interrupted
pnpm eval:campaign-report <evalDir>... --reference bare   # the report of finished evals, no run
```

Options: `[--dry-run [--json]] [--no-grade] [--id <id>] [--resume <campaignDir>] [--keep] [--claude <path>] [--codex <path>] [--opencode <path>] [--grok <path>] [--docker <path>] [--out <dir>]`. Exit codes: 0 done, 1 a run failed to start or an I/O error, 2 invalid file or arguments, 130 stopped by Ctrl-C.

#### Campaign file

One JSON file. Paths in `specs` resolve against the folder of the campaign file. Each spec keeps its own task, its configs and its graders.

| Field | Meaning |
|---|---|
| `name` | Slug, `[a-z0-9-]+`. |
| `specs` | Paths of the spec files. Each spec needs its own `name`: it names the result folder. |
| `configs` | Optional. The config names to run, in this order. Each name must exist in every spec. Without it, the campaign runs every config of the specs, and the specs must have the same config names. |
| `reference` | The config that the others are compared to. It must be one of the configs. |
| `runs` | Runs per config per spec, 1 to 20. It replaces `runs` of the specs. |
| `order` | `interleaved` (default) or `grouped`. |
| `concurrency` | Runs at the same time, 1 to 16. Default 1. |
| `budget` | `{ usd, gradersUsd? }`. `usd` is the budget of all the agent runs of all the specs. `gradersUsd` is the budget of all the command graders. |
| `retries` | Retries of a transient failure, 0 to 5. Default 0. |
| `graders` | Optional grader names. Only these graders of each spec run, and `[]` runs none. A name that no spec has is an error. Default: every grader. |

```json
{
  "name": "harness-turns",
  "specs": ["suites/vm-traffic-upstream.json", "suites/vm-csp-replay-hash.json"],
  "configs": ["vm-harness", "vm-harness-turns1"],
  "reference": "vm-harness",
  "runs": 3,
  "order": "interleaved",
  "concurrency": 2,
  "budget": { "usd": 40 },
  "retries": 1
}
```

#### Output

`eval-runner/out/campaigns/<timestamp>-<name>/` holds `campaign.json` and one folder per spec. A spec folder has the format of an eval folder (`eval.json`, `runs/`), so the viewer, `eval:grade` and `eval:metrics` work on it. `campaign.json` holds the file as resolved, the SHA of each base commit, the state of each run (`status`, `attempts`, `costUsd`), the spend and the report. `eval-runner/out/campaigns/index.json` lists the campaigns for the viewer.

A campaign does not use the run cache. A reused run would break the order and the counts. The grade cache sits in the campaign folder.

#### Order

- `interleaved`: run by run, and in each round spec by spec, then config by config. A drift of the API or of the cache then spreads over every config, and a stop on the budget leaves balanced samples.
- `grouped`: spec, then config, then run. Use it when a spec has a slow setup that you want to keep warm.

#### Budget

- Each run reserves a cost estimate before it starts: the median cost of the finished runs of its spec, or `budget.perRunUsd` of the spec while none has finished.
- A run starts only when `spent + reserved + estimate` stays within `budget.usd`. The reservation makes parallel runs safe: they cannot pass the budget together.
- At the first run that does not fit, the campaign stops all new runs. In `campaign.json` these runs have the status `budget`. In `eval.json` they have the status `skipped` and a note, and they do not count in `n`.
- A run with no CLI cost (a crash, a timeout) adds its `perRunUsd` to the spend.
- A hook that calls a model pays outside the CLI. The runner gives the agent `EVAL_COST_LOG`, a file in the run folder, out of the clone. A hook appends one JSON line per call, `{"costUsd": 0.43}`. After the run, the runner adds the sum to `metrics.cost` and to the spend, and saves it as `hookCostUsd`. A line that is no JSON object with a finite, non-negative `costUsd` counts for nothing. A container agent gets no file: its hooks run in the container.
- `budget.gradersUsd` is shared. The specs grade one after the other with what is left. Each spec applies the same estimate rule to what is left. Without it, each spec keeps its own `budget.gradersUsd`.
- `perEvalUsd` of a spec does not apply in a campaign. `perRunUsd` still caps each run.

#### Retries

A run that fails for a transient reason runs again, up to `retries` times, after a wait of 5 s, 10 s, 20 s and so on. A transient reason is an agent that a signal killed, or an error text with `overloaded`, `529`, `rate limit`, `502`, `503`, `504`, `ECONNRESET`, `ETIMEDOUT` or `EAI_AGAIN`. A timeout, a failed check and a missing executable are not transient. The cost of every attempt counts in the budget and in `costUsd`. The record in `eval.json` is the last attempt. A retry that does not fit in the budget does not start. When the last attempt failed for a transient reason, its record has `transient: true`.

#### Cancel and resume

- Ctrl-C (SIGINT or SIGTERM) stops the campaign. Queued runs never start. Running agents get SIGTERM, then SIGKILL after 10 s, on their whole process group. These runs get the status `interrupted` and do not count in `n`. The runner writes `campaign.json` and exits with 130. It skips the graders.
- A run that is in its acceptance check finishes the check first.
- A second Ctrl-C kills every agent group and exits at once. A container of a killed agent can stay: `docker ps` shows it, and its name starts with `eval-`.
- A file named `stop` in the folder of the campaign ends it after the running runs. Nothing is killed, the graders run, the status is `interrupted` and the exit code is 130.
- `--id <id>` (`YYYYMMDD-HHMMSS-<name>`) sets the id, so a caller knows the folder before the start. `--dry-run --json` prints one line, `{ id, runs, maxUsd, gradersUsd }`. `gradersUsd` is `null` when a command grader has no cap.
- `--resume <campaignDir>` runs only the runs that are missing or `interrupted`. It keeps the finished runs, the SHA of each base commit and the spend. The campaign file is optional on a resume: without it, the runner reads the file that `campaign.json` holds. A run that stopped on the budget stays stopped. To run more, start a new campaign. A resume is refused when a variable of the config that the specs name has another value than at the start.
- `--resume <campaignDir> --rerun` also runs again the runs whose failure says nothing about the agent: an agent error with `transient: true`, and a run that the budget skipped. Their old records move to `replaced` in `eval.json`. A failed check and a timeout are results: they never run again. The campaign cap still holds, and it already counts the failed runs. In the viewer, a campaign that does not run shows "Relancer les pannes" when it has such runs: the button measures the rerun (`--dry-run --json`), and only the confirm button starts it. See `docs/superpowers/specs/2026-12-18-rerun-failures-design.md`.

#### The report

For each config, against the reference: one cell per spec and one pooled cell. The runner prints it, saves it in `campaign.json`, and the "Évaluations" view shows it. `pnpm eval:campaign-report <evalDir>... --reference <config> [--resamples N] [--seed N] [--json]` computes it from finished evals, with no run. Two eval folders of the same spec (two campaigns) keep a row each: the second gets the name `<spec> (2)`. If the two eval.json files differ in what the runs measure (base commit, prompt, acceptance, setup, hidden tests, services, container, graders, expectations), the report starts with a warning that names the fields: the pooled cell mixes two measurements. The configs are not compared, because a campaign can add or remove one. A `skipped` or `interrupted` run is no sample.

**Gate for a CI job.** `pnpm eval:campaign-report <evalDir>... --reference <config> --gate [--max-drop P]` prints the report, then one gate line. The exit code is 1 when a config has a pooled 95 % interval wholly below -P points, for the pass rate or for an expectation. P is 0 by default. A drop that the interval does not confirm passes: the gate stops sure regressions only, so give it enough runs. A report with no compared config fails the gate: a green job must have compared something. The gate line repeats the spec-drift warnings. With `--json`, the output gets a `gate` field with `pass` and the failures.

```bash
pnpm eval:campaign-report eval-runner/out/<evalA> eval-runner/out/<evalB> --reference main --gate --max-drop 5
```

| Statistic | Method |
|---|---|
| Pass rate difference | The weighted difference of the rates of the two configs. |
| Pass rate p-value | Fisher exact test, two-sided, on the 2x2 table of the pooled counts. It uses the hypergeometric law and adds the probability of every table that is not more likely than the observed one. It is exact, not an approximation. |
| Pass rate interval | Percentile bootstrap, 95 %, stratified by spec: it draws with replacement inside each spec and inside each config. |
| Cost, turns, tool calls | The difference of the medians, by spec, then the weighted average over the specs. A metric that no run has stays out of the table. `turns` has no source yet: the report shows it once runs carry `metrics.turns`. |
| Metric p-value | Permutation test, two-sided. It shuffles the config labels inside each spec, and never across specs. The p-value counts the observed arrangement as one shuffle, so it is never 0. |
| Metric interval | The same stratified bootstrap, 95 %. |
| Grader findings | For each grader: the share of runs flagged among the runs with an `ok` grade, a Fisher p-value on the counts, and a stratified bootstrap interval of the difference of shares. |
| Grader findings per run | For each grader: the mean count of findings per run with an `ok` grade. With samples, the count of a run is its findings over its `ok` samples. A stratified permutation test on the difference of means gives the p-value, and a stratified bootstrap gives the interval. Use it when the verdict of a spec is always yes or always no: the share of flagged runs cannot move there, the count can. |
| Consistency | For the pooled line: the specs where every run of a config passes (pass^k), and the specs where at least one run passes (pass@k), for each side. Only the specs with at least 2 judged runs on both sides count. A high pass rate with a low pass^k means a config that passes often but not reliably. |
| Cost per passing run | For the pooled line: the cost of all the counted runs of a config, failures and infra failures included, over its runs that pass. "no pass" when no run passes. A spec that the pass rate leaves out (one side has only infra failures) still adds its cost, so the figure is then too high. |
| Power | The runs per config for 80 % power at alpha 0.05. For each n from 2 up, it draws 1000 pairs of binomial counts with the observed rates, and counts the pairs where Fisher gives p below 0.05. The first n that reaches 80 % wins. It shows "over 200 runs" when no n up to 200 does. With equal observed rates it shows "no observed difference". |

Details:

- The weight of a spec in a pooled difference is `na * nb / (na + nb)`, with `na` and `nb` the run counts of the two configs in that spec. With equal counts it is the plain average.
- A permutation or a bootstrap uses 10 000 resamples. `--resamples` changes it. The generator is `mulberry32`, seeded: the same runs and the same seed give the same report. The seed of each statistic comes from its label (config, spec, metric), so the result does not depend on the order of the computation.
- The bootstrap interval always holds the point estimate. With a few runs the percentiles can miss it, and the report then widens the interval to it.
- The Fisher test of a pooled cell ignores the specs. If the specs differ much in difficulty and the counts per spec are unbalanced, trust the stratified interval more than the pooled p-value.
- The power uses the observed rates. They are noisy with a few runs: read it as an order of magnitude.
- Ceiling: when the reference passes every run of a spec, the config cannot show a gain on that spec. The report adds a `ceiling` line with the counts, and the cell gets `ceiling: true`. The same holds for an expectation. With a few runs, 3/3 is weak evidence of a ceiling: add runs or a harder spec before you conclude that a config brings nothing.

#### Launch from the viewer

`build.ts --serve` has a page to start a campaign: "Évaluations", then "Lancer". Set `suites` in the [configuration](#configuration) first.

1. Choose a suite, the tasks, two configs or more, the reference, the runs and the graders. The page shows the likely spend and time, from your earlier runs.
2. Click "Lancer". The page shows the maximum spend that the runner computes. No agent has started yet.
3. Click "Lancer la campagne". **This starts agents and costs money.**
4. Follow the campaign in "En cours". "Arrêter après le run en cours" keeps the results and runs the graders. "Arrêter maintenant" kills the runs and loses their spend. "Reprendre" runs what is left.

- The tasks of a suite are the `*.json` specs directly in its folder. Two specs with one name are variants: the file `<name>.json` is the task, or else the first file. The page lists the other files with their reason.
- One campaign runs at a time. It outlives the page. Ctrl-C, SIGTERM or the end of the terminal stops the server, and the campaign ends after its current run. After a crash or a kill of the server, the campaign goes on: start the server again to follow it.
- The files of the launcher are in `eval-runner/out/campaigns/launcher/`: the campaign file, the output (`.log`) and the process id (`.pid`).
- The routes `/api/*` need a token that only the served page holds. A `POST` also needs the `Origin` of the server and the type `application/json`. The server listens on `127.0.0.1` only.
- The launcher uses `ps`, so it needs macOS or Linux.

#### Read the result

The page of a campaign opens with one sentence per config, against the reference, over all the tasks.

- **net**: the 95 % interval excludes 0 and p is below 0.05. **tendance**: p is below 0.20. Else the page says that no difference is measurable. This does not prove that the configs are equal.
- The last part of the sentence gives the sample. It names the runs per config that would confirm the observed pass-rate difference (80 % power). Without a difference, it names the smallest pass-rate difference that a Fisher test shows 4 times out of 5 with this sample.
- A run whose check failed for an infra reason is left out of the pass rate, unless the agent timed out or stopped partway. Its cost and its grades still count. Code of the agent can cause such a failure, for example with the exit code of `infraExitCode`. So the sentence says how many there are, and gives the pass rates with them as failures: run `recheck.ts` on them. A report saved by an older version counts them as failures, and the sentence says so.
- "Ce qui est évalué" shows the tasks, the checks, the configs and the graders, from the saved evals. Set `task.summary` and the `description` fields in the specs.
- A failed run shows its failing tests (evals of a runner that saves `acceptance.failed`) and the end of its log.

### Budget

- Each run gets `--max-budget-usd <perRunUsd>`.
- The runner starts a run only when `spent + perRunUsd <= perEvalUsd`. The other runs get the status `skipped`, and they do not count in `n`.
- The CLI can go a little over its cap on the last request.
- Runs go in round-robin order over the configurations, one at a time.
- A run over `task.timeoutSec` gets SIGTERM, then SIGKILL after 10 s. Its status is `timeout`. It is still scored and checked.

### Mirror

`task.repo` is your working checkout. You edit it during an eval, and git maintenance rewrites its object store. A run that clones from it can fail, or can read a half-written state. So the runner clones each run from a bare mirror of the repository, not from the checkout.

- The mirror lives in `eval-runner/out/cache/mirrors/<hash>`. `<hash>` is a hash of the absolute path of `task.repo`. The runner prints the path once per eval.
- The first eval runs `git clone --mirror` of `task.repo`. Each later eval runs `git fetch --prune` in the mirror, so the mirror follows every branch and tag of the checkout.
- The base commit must be in the mirror. If it is not under a ref (a commit on a detached HEAD), the runner fetches it by its id from `task.repo`.
- A lock file, `<hash>.lock`, guards the creation and the fetch. Evals that run in parallel on one repository wait for each other. The runner removes a lock whose process is gone. If a lock stays, delete the file.
- The clone of a run shares no object file with the mirror, so a later fetch or prune of the mirror cannot break a run.
- The clones of the command graders come from the mirror too. `pnpm eval:grade` alone creates the mirror at the first clone.
- `node eval-runner/recheck.ts` and the hidden tests (`task.hiddenTests`) still read `task.repo`.
- The runner does not set up submodules in a clone, with or without the mirror.
- The mirror is a cache. Delete `eval-runner/out/cache/mirrors` to free the disk. The next eval creates it again.
- `task.mirror: false` clones from `task.repo` itself, as before.

### Isolation

Each run works in a throwaway local clone under `os.tmpdir()`. The clone has no remote, so a push has nowhere to go. The runner reads the source repository with `git clone`, `git fetch`, `git rev-parse` and `git status` only. It never pushes, merges or rebases. The runner removes each clone, unless you pass `--keep`.

The working tree guard still watches `task.repo`, to catch an agent that writes outside its clone into your checkout. The runner takes `git status --porcelain` right before each run and compares it right after that run. A change in that window stops the eval and marks the run as an error. Your own edits between two runs never count. The runner prints one warning per repository if the status changed during the last run or during the grading. The warning names the phase (the runs or the grading) and lists the status lines that appeared and disappeared, ten at most. An edit of yours during a run or during the grading still triggers it: the guard cannot tell your edit from the agent.

Guards against an agent that tries to leave its clone:

- The clone is a new repository that fetches the base commit from the mirror. It writes its own pack, so it shares no object file with the mirror or the source repository, and it has no alternates.
- The clone has a `pre-push` hook that fails. The agent process gets `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=protocol.allow` and `GIT_CONFIG_VALUE_0=never`, which turns off every git transport, a local path included. `Bash(git push:*)` stays disallowed, but it is a prefix rule, so `git -C . push` bypasses it.
- After the setup commit and before the agent starts, the runner copies `.git` of the clone to a new `eval-runner-git-*` directory under `os.tmpdir()`, with mode 0700. The agent never gets its path: not in the argv, the environment, the working directory or a generated file. After the agent stops, the runner never reads or writes `.git` of the clone: the agent can make it a symlink, a `gitdir:` file, or fill it with its own config, hooks and attributes. Right before the diff, the runner writes the config of its copy from memory and deletes its `hooks` and `info` directories. It refuses a copy that has a `commondir` file. The diff runs as `git --git-dir=<runner copy> --work-tree=<clone>`, with `core.fsmonitor`, `core.hooksPath`, `core.attributesFile` and the system and global config turned off, and `--no-ext-diff --no-textconv`. The runner removes the copy after the diff, and after an error too.
- On a timeout, the runner sends SIGTERM to the process group of the agent, then SIGKILL after 10 seconds. It waits until the group is gone before the acceptance command starts, for 5 seconds at most after the SIGKILL. Then it closes the output pipes and records the timeout.
- The runner does not follow a symlink of the base commit when it writes `CLAUDE.md` or a skill. It refuses a skill path whose parent directory is a symlink, and it removes an existing skill directory before the copy.

Residual risk: a process that the agent detaches into its own session leaves the process group, so the timeout does not kill it. It can outlive the run and overlap the acceptance command of the run and the next runs. The runner cannot contain it without an OS boundary. For an untrusted task, run the eval in a container, in a VM or as a dedicated user.

With `sandbox: true`, the Bash commands of the agent and their child processes write only in the clone and have no network (macOS Seatbelt). A probe on Claude Code 2.1.325 checked it: a script that writes to `~/.cache` succeeds without the sandbox and fails with `EPERM` with it, and a write to the `$TMPDIR` of the runner fails too. A detached process stays in the sandbox, so it cannot reach the runner files or the source repository. A second probe checked that a `sandbox.excludedCommands` in the `.claude/settings.json` of the clone does not open the sandbox, and that Claude Code refuses a Write of `.claude/settings.local.json` by the agent. Limits: Read, Edit and Write are not sandboxed (the permission rules guard them), and the `claude` process itself runs as your user.

Known limit: the runner cleans the process group when the output of the agent closes, not when the agent exits. If the agent leaves a child in its group that keeps the output open, the runner waits until the timeout. The run then shows `timedOut: true` with an exit code of 0, and it counts as a timeout. The timeout still kills the group, so no child survives into the diff.

Residual risk: an agent with shell access can unset the environment variables and delete the hook. It can also use absolute paths to reach files outside the clone; the permission system of the CLI is the guard for that, not the runner. The acceptance command runs code from the clone by design. The isolation of the clone (no remote, no shared objects, a git dir that the runner owns) is the main guard.

The clone keeps only the base commit and its ancestors. The runner makes an empty repository and fetches the base commit only, so a later commit (the solution of a task mined from a past session) is not in the clone: no ref, no object. The fetch writes a new pack, so no object file is shared with the source repository.

Codex and opencode configs can run in a container (`container: true`, see above). Claude Code runs on the host.

### Output

Under `eval-runner/out/<evalId>/`, which git ignores. `evalId` is the UTC date, then the spec name.

| Path | Content |
|---|---|
| `eval.json` | Spec, base SHA, CLI version, runs with their metrics, steps and grades, and the median, min, max, pass rate and grade counts per configuration. |
| `configs/<config>/<base>/edits.patch` | The diff of the files that the `edits` of the config changed, from their text before the edits. `<base>` is the short SHA of the base commit. |
| `runs/<runId>/claude.json` | The CLI result (Claude Code). |
| `runs/<runId>/events.jsonl` | The raw JSON events (Codex, opencode). |
| `runs/<runId>/transcript.jsonl`, `subagents/` | Copy of the transcript. For Codex and opencode, the transcript built from the events. |
| `runs/<runId>/session.json` | The session file of the viewer. |
| `runs/<runId>/diff.patch` | The final diff against the setup commit. |
| `runs/<runId>/acceptance.log` | The last 64 KB of the acceptance output. `eval.json` holds the names of the failing tests (`acceptance.failed`, 50 at most). |
| `runs/<runId>/grade-<name>.log` | The stdout and the stderr of the command grader `<name>`. |
| `eval-runner/out/index.json` | The list of evals. |
| `eval-runner/out/campaigns/<id>/` | A campaign: `campaign.json` and one eval folder per spec. See [Campaign](#campaign). |

> **Warning:** the output holds your transcripts and the agent diffs. Do not commit or share it.

### Known leaks

- Without `bare`, the `~/.claude/CLAUDE.md` of the user and the user skills can still load into every configuration. The result records `claude --version`.
- Only committed content is cloned. Uncommitted changes in the source repository are not part of the task.
- The "→ session" link opens only if the build indexed that transcript, so the run must be inside the `--days` window.
- In print mode, `interrupts` and `refusals` stay at 0, and the view hides a metric row where every run has 0.

## What the signals mean

All thresholds are choices, not measured optima. They are constants at the top of `waste.ts`.

Each agent has its own waste table, and no total joins two agents. For Codex, opencode and Grok:

- There is no cold resume and no cache invalidation: these rules use the cache prices and lifetimes of Claude Code.
- A request with no known price makes a cost "≥" or "unknown", never 0. Set `prices` in the config to price a model.
- A session that hides commands is out of the loops, the retries and the task verdicts. A session that hides requests is out of the subagent cost. The table and the tracer say how many.
- The error classes come from messages of Claude Code, so most loops of another agent are `exit_code` or `other`.
- The viewer gives no prompt to copy and no advice: both name files and hooks of Claude Code.

- **Cold resume.** A request rewrites more than half of a context larger than 20,000 tokens after a pause of 5 minutes or more. The cost shown is the extra cost over the same request with a warm cache, so it is an upper limit: after one hour the cache is gone whatever you do.
- **Cache invalidation.** The same rewrite after a pause shorter than 5 minutes. Usually a model or settings change.
- **Error loop.** The same failure 3 times or more: same agent, tool and message. Each loop gets a class: `exit_code`, `permission`, `blocked`, `stale_file`, `not_found`, `timeout` or `other`. The cost counts only the requests that launched the repeats, so it is a lower limit.
- **Retry streak.** The same call (agent, tool, target) after a failure of that call, within the last 8 calls of the agent. It overlaps with error loops: do not add the two rows.
- **Subagent runs.** Raw cost of each subagent. No verdict on whether it was worth it.
- **Verified task.** A test, build, lint or typecheck command ran after the last edit of the task: a command of the class `test`, `types`, `lint` or `build` (see [Behavior metrics](#behavior-metrics)), for example `pnpm test`, `pnpm --dir web test:unit`, `pnpm check:types`, `pnpm exec eslint`, `tsc`, `vitest`, `svelte-check`, `playwright test`, `node --test`, `pytest`, `mypy`, `ruff`, `cargo test|check|build|clippy`, `go test|build|vet`. An edit after the check cancels it. `check` gives the result of that last command: `failed` when it exits with an error, or when its output holds a failure line (`FAIL `, `2 failed`, `3 errors`, `error TS2304`), because `| tail` hides the exit code; `passed` otherwise; `unknown` when it has no result (interrupted, still running).
- **Interruption.** You stopped the agent (`[Request interrupted by user]`).
- **Refusal.** You refused a tool call (`refusals`), or the permission system denied it (`denials`: auto mode classifier, safety check, permission rule).
- **Classifier outage.** The auto mode classifier gave no verdict, so the call never ran (`outages`). An outage is not an error of the agent. A check that an outage blocked does not verify the task.
- **Created merge request or pull request.** The first mention of a merge request, over all sessions in the window, comes from a creating command:
  - GitLab: a `remote:` line after `git push -o merge_request.create`. The line counts even when a later command of the same call failed;
  - GitHub: a line that starts with the pull request URL after `gh pr create`. A failed call creates nothing: it prints the URL of the pull request that already exists.

  The rule uses the first mention because GitLab prints the same `remote:` line for a merge request that already exists.

## Log archive

An agent can delete its old session files. Claude Code deletes a transcript older than `cleanupPeriodDays` (30 days by default). `pnpm archive-logs` keeps a compressed copy, so that a long eval keeps its sessions.

```bash
pnpm archive-logs                      # copy to ~/Archives/agent-logs
pnpm archive-logs --dest /Volumes/x    # copy to another folder
pnpm archive-logs --min-age-days 0     # copy the files that changed today too
```

- Claude (`~/.claude/projects`), Codex (`sessions` and `archived_sessions`) and Grok (`~/.grok/sessions`): the command copies each file that did not change for 2 days to `<dest>/<agent>/<path>.zst`. A file that changes later is copied again. `manifest.json` holds the size and the change time of each copy.
- opencode: the command takes a snapshot of `opencode.db` with `sqlite3 .backup` once a week, and keeps the 8 newest snapshots.
- The command never removes a copy. The removal of an opencode snapshot older than the 8 newest is the only exception.
- The command never reads a session and never changes a source file. The folders are `0700` and the files `0600`.
- The copy stays on the same disk as the sources. Copy the archive to another disk to survive a disk failure.

Run the command every day at 03:30 with launchd:

```bash
pnpm -s archive-logs --print-plist > ~/Library/LaunchAgents/com.session-explorer.archive-logs.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.session-explorer.archive-logs.plist
```

The job writes its log to `~/Library/Logs/agent-logs-archive.log`. To stop it:

```bash
launchctl bootout gui/$(id -u)/com.session-explorer.archive-logs
rm ~/Library/LaunchAgents/com.session-explorer.archive-logs.plist
```

## Hook heartbeat

A hook can die without a sound: a renamed script, a broken `jq` pipe, a timeout. Claude Code goes on, and nothing tells you that the gate stopped. `hook-heartbeat/heartbeat.ts` reads the configured hooks and the transcripts, and gives one verdict per hook.

```sh
node hook-heartbeat/heartbeat.ts --days 14 --project /path/to/my-app
```

| Option | Meaning |
|---|---|
| `--days N` | Window of the report. Default 14. |
| `--baseline-days N` | Period before the window that gives the usual trace rate of each hook. Default 60. |
| `--project <dir>` | Also read `<dir>/.claude/settings.json` and `settings.local.json`. Repeat it for several projects. A project hook counts only the sessions whose working directory is inside `<dir>`. |
| `--json` | Print the `harness/v1` result. |

The tool reads the hooks of `~/.claude/settings.json`, `~/.claude/settings.local.json`, the project files, and the enabled plugins (`hooks/hooks.json`, or `hooks` in `.claude-plugin/plugin.json`, of the installed version). The configuration key `heartbeat.projects` holds default project directories.

| Verdict | Meaning |
|---|---|
| `alive` | The hook left a trace in the window, and its last traces are not all errors. |
| `erroring` | Its last 3 traces (or fewer, if it has fewer) are errors: a timeout, a non-blocking error, or an exit code other than 0 and 2. |
| `silent` | No trace in the window, while its event occurred and at least 5 traces were expected. |
| `unknown` | The transcripts cannot tell. The `reason` field says why. |

### How a hook leaves a trace

Observed in Claude Code 2.1 transcripts:

| Row | Written when | Names the command |
|---|---|---|
| `attachment.type: hook_success` | The hook printed something on stdout or stderr | Yes, or its `statusMessage` when it has one |
| `hook_cancelled` | The hook timed out (`timedOut: true`) or was cancelled | Yes |
| `hook_non_blocking_error` | The hook failed without blocking | Yes |
| `async_hook_response` | An async hook answered | Since mid-October 2026, with `pluginId` for a plugin hook; before, often empty |
| `hook_additional_context`, `hook_system_message`, `hook_blocking_error` | The hook added context, showed a message, or blocked | No |
| `system`, `subtype: stop_hook_summary` | A Stop event ran its hooks | Yes, every Stop hook in `hookInfos`, quiet or not, with its duration |

A trace that names no command goes to the only hook that could have left it. With several candidates, it counts as `shared` for each of them, and in `unattributed` per event.

A quiet hook that succeeds leaves no trace. So `silent` compares the window with the usual trace rate of the hook: traces per event during the baseline period. A Stop hook has a rate of 1, because the stop summary lists it every time. The events come from the transcripts: tool calls for `PreToolUse`, successful tool results for `PostToolUse`, user prompts for `UserPromptSubmit`, stop summaries for `Stop`, compactions for `PreCompact`, and the traces of all `SessionStart` hooks for `SessionStart`. Other events have no count.

### Limitations

- A hook that never prints anything gets `unknown`, unless it is a Stop hook. The tool cannot tell a quiet hook from a hook that never ran.
- When several hooks share an event and leave anonymous traces (`UserPromptSubmit` often), none of them can be called silent.
- A hook with an `if` condition gets no event count: the transcript does not evaluate the condition.
- A hook added during the window has events counted from the start of the window.
- The trace formats are not a documented contract. A Claude Code update can change them.

## Optional hook: cache-warn

`cache-warn/hook.ts` is a `UserPromptSubmit` hook. It warns you when your prompt meets a cold cache on a large context. It never blocks the prompt.

The hook warns when two conditions are true:

- the last request of the session is older than the cache lifetime (1 hour, or 5 minutes after a 5-minute cache write);
- that request had a context of 100,000 tokens or more.

The warning gives the pause, the context size and the extra cost over a warm cache. It shows once per pause. The hook also appends one line to `~/.claude/logs/cache-warn.jsonl`, with numbers and ids only, never prompt text.

To install it, add this entry to `~/.claude/settings.json`. Replace the path with the path of your clone.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "node /path/to/session-explorer/cache-warn/hook.ts", "timeout": 5 }] }
    ]
  }
}
```

The hook prices the request with `session-explorer/price.ts`. Any failure ends with exit code 0 and no output. A child process started with `CC_HANDOFF_LLM` set skips the hook.

## Output

| File | Content |
|---|---|
| `out/index.json` | One row per session: cost, tokens, errors, `interrupts`, `refusals`, `denials`, `outages`, task verdicts with `tasks.verified` and `tasks.failed`, `mrs`, the `behavior` metrics. Totals of the waste signals. |
| `out/sessions/<id>.json` | The event list of one session, for the viewer. |
| `out/waste.json` | One row per finding. `byAgent` holds the findings of the other agents. |

> **Warning:** `out/` holds excerpts of your transcripts: prompts, commands, file paths and error messages. Do not commit or share it. The repository ignores it.

## Limitations

- Claude Code only. Codex, Cursor and other agents are not read.
- Prices come from the table in `price.ts`, at public list prices. A model that is missing gets no cost, and the build prints its name.
- A merge request created before the window, then pushed again with `-o merge_request.create`, counts as created. A merge request created in a web UI is not seen. GitHub Enterprise hosts are not recognized.
- The retry key of an MCP call has no arguments, so two different calls to the same MCP tool after a failure count as a retry.
- The viewer text and the cache-warn message are in French.

## Credits

- [agentplay](https://github.com/Entelligence-AI/agentplay) (Apache-2.0) gave the idea of error classes and of the retry window. No code is copied.
- [D3](https://d3js.org) v7.9.0 (ISC) is bundled in `session-explorer/viewer/d3.min.js`.

## License

MIT. See [LICENSE](LICENSE).
