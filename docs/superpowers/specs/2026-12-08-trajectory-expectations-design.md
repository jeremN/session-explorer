# Trajectory expectations: one verdict per rule, for eval runs and for real sessions

## Intent

deepeval (Apache-2.0, Python) scores the trace of an agent with metrics such as ToolCorrectness, StepEfficiency and PlanAdherence. Each metric gives a score, a threshold and a reason. The owner asked (2026-12-08) whether this repository needs a second tool of that kind.

This repository already has most of the parts:

- `readers/` turns the sessions of Claude Code, Codex, opencode and Grok into one row format.
- `session-explorer/behavior.ts` cuts a session into steps and counts them (`testRuns`, `redGreenCycles`, `rereads`, `lintOnlyAtEnd` and others).
- `session-explorer/waste.ts` finds error loops, retries and cold resumes.
- `context-tracer/tracer.ts` gives one verdict per task: brain searched `before` the first edit, `after` it, or `never`.
- `eval-runner/score.ts` runs this same pipeline on each eval run. `campaign-report.ts` compares the medians with a permutation test.

What is missing is a rule with a verdict. Today a person reads `testRuns: 0` in a table and decides that the run did not verify its work. No field says "this run broke the rule", and no report counts the runs that broke it. deepeval has that shape. This design adds it to the existing pipeline. It adds no second tool.

## Goals

- An expectation is a rule on the trajectory of one session: its steps, its behavior counts, its waste, its tracer verdicts and the files it edited.
- One pure function checks a list of expectations and gives one verdict per expectation: `pass`, `fail` or `unknown`, with a reason of one line.
- eval-runner: a spec sets `expectations`, and the rules of the config file apply too. Each run gets its verdicts. The comparison counts the runs that pass each expectation, per config, and the campaign report tests the difference with Fisher, as it does for a grader.
- session-explorer: the config file sets `expectations`. Each session of the index gets its verdicts. A `--expect` table gives the share of sessions that pass each expectation, per agent.
- A verdict on an old eval comes from its saved transcripts, with no new run: `pnpm eval:metrics` adds it.

## Non-goals

- An LLM judge of the trajectory (TaskCompletion, PlanAdherence). The review graders already judge the diff. A trajectory judge needs the text of the session, and so a new privacy decision. It can come later as a grader that reads the steps.
- A dependency on deepeval, or Python.
- New behavior counts. The expectations read the counts that exist. A new count is a separate change to `behavior.ts`.

## Anti-goals

- An expectation that changes the pass rate. The acceptance check decides `passed`. An expectation is a measure next to it, never a gate. A rule that becomes a gate becomes a target (Goodhart).
- A `fail` when the session cannot say. A session whose reader returns `unknown: ['commands']` gives `unknown` for each rule on commands, not `fail`.
- Command text or file content in a verdict. The reason holds counts, class names and the paths of edited files only, as `steps` does today.
- Code in the spec. An expectation is data from a closed list of kinds. The spec runs no JavaScript in the runner process.

## The expectation kinds

Each expectation has a `name` (unique in its list) and one kind. The list is closed: an unknown kind is a spec error.

The kind is the key that holds the main value. The other fields refine it.

| Kind key | Other fields | Pass when | Example |
|---|---|---|---|
| `count`: a metric name | `min?`, `max?` | The behavior count or run metric is in the range. | `{ "name": "ran tests", "count": "testRuns", "min": 1 }` |
| `after`: a step class | `last`: a step class | A step with the `after` class comes after the last step with the `last` class. Pass when no step has the `last` class. | `{ "name": "tested after last edit", "after": "test", "last": "edit" }` |
| `before`: a step class | `first`: a step class | A step with the `before` class comes before the first step with the `first` class. Fail when a step has the `first` class and no step before it has the `before` class. | `{ "name": "explored before edit", "before": "explore", "first": "edit" }` |
| `skill`: a skill name | `min?` | The `Skill` tool loaded the skill at least `min` times (default 1). Uses `skillLoads` of `score.ts`. | `{ "name": "loaded pnpm skill", "skill": "pnpm" }` |
| `edits`: `{ only?, never? }` | | Each edited file matches a glob of `only`, and no edited file matches a glob of `never`. | `{ "name": "no lock file edit", "edits": { "never": ["**/pnpm-lock.yaml"] } }` |
| `brain`: a tracer verdict | | Each task of the session with an edit has this verdict (`before`). Unknown when no task has an edit. | `{ "name": "docs before edit", "brain": "before" }` |

A step class is one of `STEP_ORDER`: `test`, `test-failed`, `types`, `lint`, `build`, `edit`, `install`, `git`, `explore`, `other`.

### Rules on steps

- **Order.** `behaviorOf` sorts the rows of the main agent and of its subagents by timestamp before it makes the steps. A subagent step therefore sits at its real place in time. The rules use this order.
- **All classes, not the first.** A step has all the classes of its segments (`classes`). The saved `steps` field holds only the first class (`primary`). The rules read `classes`. A `sed -i … && pnpm test` step has the classes `edit` and `test`: it is the last edit and also a test after it, so `after: test, last: edit` passes on it.
- **A red test is a test.** A failed test keeps the class `test`. So `tested after last edit` passes when the last test after the edit failed. That is on purpose: the rule asks whether the agent checked its work, and the acceptance check says whether the work is right. A spec that wants a green test last can add `{ "after": "test", "last": "test-failed" }`.
- **Absent metric.** A `count` rule on a metric that the session does not have gives `unknown`. Examples: `lintOnlyAtEnd` when no step lints, or a behavior count in an eval of an older runner before `pnpm eval:metrics`.

The edited files of `edits` come from the `Edit`, `Write`, `MultiEdit` and `NotebookEdit` calls. A shell edit (`sed -i`, a redirect) gives no reliable path. Rule: a session with a shell edit step gives `unknown` for an `only` rule, because the edited set is a minimum. A `never` rule can still fail on the paths it knows. In eval-runner, the diff of the run is the true set: `edits` reads the file list of `diff.patch` in place of the calls. `workspace.ts` measures that diff against the setup commit, so the `remove`, `files` and `edits` of a config are not in it. Step 2 checks that the setup command of the task and the hidden tests are not in it either.

### The reason

One line, built from numbers and names. Examples:

- `ran tests: fail, testRuns 0 (min 1)`
- `tested after last edit: fail, last edit at step 41 of 44, last test at step 30`
- `no lock file edit: fail, edited pnpm-lock.yaml`
- `docs before edit: unknown, the reader does not know every command`

## The function

`session-explorer/expect.ts`, pure, no file access, next to `behavior.ts`:

```ts
export type Verdict = { pass: boolean | null; reason: string }; // null: unknown
export type TrajectoryInput = {
	steps: Step[];
	metrics: Record<string, number | undefined>; // BehaviorMetrics plus the run metrics when there are any
	skills: Record<string, number>;
	edited: { files: string[]; complete: boolean };
	brain: Array<'before' | 'after' | 'never'>;
	unknown: Unknown[]; // from the reader
};
export function checkExpectations(input: TrajectoryInput, rules: Expectation[]): Record<string, Verdict>;
export function parseExpectations(raw: unknown, at: string): Expectation[]; // throws SpecError
```

`parseExpectations` serves the spec and the config file. Both use the same error text.

## eval-runner

- One field name everywhere: `expectations`, as `commands` today. It is in the spec (top level), in a config of the spec, and in the config file.
- The rules of a run: the rules of the config file, then the rules of the spec, then the rules of the config of the spec. A later rule replaces an earlier rule with the same name. A rule with `"off": true` removes the rule of that name. Example: a spec turns off a config file rule about pnpm on a task in Python.
- The runner writes the resolved rules into `eval.json`, with the origin of each rule (`file`, `spec`, `config`). `pnpm eval:metrics` reads these saved rules, never the config file of the day. An edit of the config file therefore never changes the verdicts of an old eval. A verdict keeps the origin of its rule.
- `commands` already merges the config file and the spec in this way (`score.ts`). Unlike the `commands`, the expectations are saved, so a recompute gives the same verdicts.
- Run record: `expectations: Record<name, Verdict>`, next to `metrics`. `steps` stays as it is.
- The expectations are not part of the cache key. A cached run gets its verdicts from its saved transcript with the rules of the new spec, as the behavior counts do today.
- `stats.ts`: `ConfigStats.expectations: Record<name, { passed, n, unknown }>`. An `unknown` verdict is no sample.
- `campaign-report.ts`: one line per expectation, config against reference, Fisher on `passed / n`, the same format as a grader line.
- Viewer: the "Comparaison" panel gets one row per expectation (`7/10`). The "Runs" panel shows the failed expectations of a run as a short list under its band.
- `metrics.ts` (`pnpm eval:metrics <evalDir>`) computes the verdicts again from the saved transcripts and the saved spec.

## session-explorer

- Config file: `expectations`, the same array. It applies to the real sessions and to the eval runs (see eval-runner). Optional `projects` per rule (a regular expression, as `--projects`): a rule about pnpm has no meaning in a Python repository.
- Index row: `expectations` per session, as `behavior` today.
- `node session-explorer/build.ts --days 30 --expect`: one line per expectation, per agent: sessions that pass, fail, unknown. The same shape as `--waste`.
- Viewer: one column per expectation in the session list, and a filter "fails <name>".

A real session has no task spec, so only general rules make sense there: tests after the last edit, no lock file edit, docs before edit. The same rule in a spec and in the config file gives one number on controlled runs and one on daily work.

## Multi-agent

The input comes from the rows of `readers/`, so each agent gets verdicts. Two limits:

- A reader that does not know every command (`unknown: ['commands']`) gives `unknown` for `count`, `after` and `before` rules on command classes.
- The Codex reader does not turn an `apply_patch` in a shell command into an edit call (decision of the waste step, 2026-12-01). Such a session has no reliable edited set, so an `only` rule gives `unknown` outside eval-runner.

## Order of work

1. `expect.ts` and its tests: each kind, `unknown`, the reason text, the parser errors. Free.
2. eval-runner: spec field, run record, `stats.ts`, `metrics.ts`, report, viewer. Tests with fake transcripts. `agents.ts` builds the rows of Codex, opencode and Grok runs and does not keep the `unknown` of the reader today: carry it to `scoreRun`.
3. A free proof: `pnpm eval:metrics` on the evals of an existing four-agent campaign with three rules (`ran tests`, `tested after last edit`, `no lock file edit`). Read the counts per agent. No new run.
4. session-explorer: config field, index, `--expect`, viewer.

## Risks

- A rule can look objective and still be wrong. `tested after last edit` fails a run whose last edit was a comment. The reason shows the step numbers, so a person can check.
- The classes come from command patterns. A test command that the patterns do not know is not a `test` step, and `ran tests` fails. The spec `commands` field fixes it, as today for the behavior counts.
- More numbers make more chance results. The campaign report already prints the power of each test. With ten independent rules at a 5 % level, the chance of at least one false difference is 1 − 0.95^10, about 40 %. Fisher at 5 runs against 5 is more conservative than that level, so the true rate is lower. The report prints no correction today: a person reads one rule at a time.

## Decisions of the owner (2026-12-08)

- One field name, `expectations`, in the spec, in a config of the spec and in the config file.
- The rules of the config file also apply to the eval runs, with a copy of the resolved rules in `eval.json`. The other choice was to keep a spec self-contained. It gives verdicts that never depend on the local config, but each general rule must then be copied into each spec.
- A rule that does not apply gives no verdict, neither pass nor unknown: an `after` rule without a `last` step, a `before` rule without a `first` step, a `brain` rule without a task. Reason: on real sessions, the sessions without an edit made `tested after last edit` pass 824 times out of 844, while 4 of the 24 sessions that edited passed it.
