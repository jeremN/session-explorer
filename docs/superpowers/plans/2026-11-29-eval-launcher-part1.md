# Eval launcher, part 1: portable specs and generic graders — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A spec can name machine-specific values as `${NAME}` from the local config, describe its task, configs and graders in plain words, and use generic graders shipped in `eval-runner/graders/`.

**Architecture:** `loadSpec` expands `${NAME}` in the raw JSON before validation, with values from `vars` of the local config (`loadConfig` in `context-tracer/tracer.ts`, which eval-runner already imports), then from the environment. Three optional description fields join the validated spec and stay out of the cache key. The graders are plain Node scripts that follow the existing command-grader contract; their testable parts live in small modules.

**Tech Stack:** Node ≥ 23.6 with type stripping, `node:test`, no dependency. Graders are `.mjs`.

**Spec:** `docs/superpowers/specs/2026-11-29-eval-launcher-design.md`, part 1.

## Global Constraints

- No dependency. `pnpm test` and `pnpm typecheck` pass after each task.
- `pnpm`, never `npm`, in commands, docs and messages.
- Nothing specific to one company in the repository: no internal prompt, ticket number, folder name of a private monorepo, or absolute path of a machine. Project-specific values go in `~/.config/session-explorer/config.json` (or `$SESSION_EXPLORER_CONFIG`).
- Existing specs load and keep their cache keys: a spec without `${NAME}` and without description fields behaves as today.
- Grader contract unchanged: stdout `{"findings": [...], "costUsd": n}`, findings `{severity, file, line, rule, summary}`; the answer of a model goes to stderr (the grade log).
- Commit messages: one conventional line, no body, no `Co-Authored-By` trailer.

## Deviation from the spec

The spec moves `loadConfig` to a shared module. eval-runner already imports `loadConfig` from `context-tracer/tracer.ts` (`score.ts`, `mine.ts`), so the plan keeps it there and only extends its `Config` type. The resume check on changed variables belongs to part 2 (it needs `campaign.json` to save them) and is not in this plan.

## Review Focus

- Lowercase placeholders `${host}` and `${port}` in `services[].agentEnv` must stay as they are: they are filled at run time. Test in Task 1.
- Runtime names `${EVAL_SPEC_DIR}`, `${EVAL_DIFF}` and the other `EVAL_*` names the runner sets (except `EVAL_RUNNER`) must stay as they are in commands. Test in Task 1.
- A value that holds `$` or `${OTHER}` must not be expanded again (one pass). Test in Task 1.
- A leading `~` in a config value expands to the home folder; a `~` inside a value does not. Test in Task 1.
- A grader whose CLI (`claude`, `codex`, `pnpm exec stryker`) is missing exits 1 with one stderr line that names the missing command, never with empty findings. Tests in Tasks 3 and 4.

---

### Task 1: `${NAME}` variables in specs

**Files:**
- Create: `eval-runner/vars.ts`, `eval-runner/vars.test.ts`
- Modify: `context-tracer/tracer.ts` (type `Config`), `eval-runner/spec.ts` (`loadSpec`), `eval-runner/spec.test.ts`

**Interfaces:**
- Produces: `expandVars(raw: unknown, values: Record<string, string>, file: string): unknown` — returns a copy with each string expanded; throws `SpecError` on an unknown name. `specVars(config?: Config, env?: NodeJS.ProcessEnv): Record<string, string>` — `config.vars` (with a leading `~` expanded), then `env`, plus `EVAL_RUNNER` = absolute path of `eval-runner/`. `Config` gains `suites?: string[]` and `vars?: Record<string, string>`.
- Rules: a name is `[A-Z_][A-Z0-9_]*` inside `${…}`. Names that start with `EVAL_`, other than `EVAL_RUNNER`, are left as is. Lowercase names are left as is. Config values win over the environment.

- [ ] **Step 1: Write the failing tests** in `eval-runner/vars.test.ts`:
  - `expands a name in every string, nested in objects and arrays`: `{ a: '${REPO}/x', b: ['${REPO}'], c: { d: 1 } }` with `{ REPO: '/r' }` gives `{ a: '/r/x', b: ['/r'], c: { d: 1 } }`.
  - `an unknown name is an error that names it and the file`: throws matching `/spec\.json: \$\{MISSING\} has no value/`.
  - `leaves lowercase placeholders and runtime EVAL_ names`: `'${host}:${port} ${EVAL_SPEC_DIR} $HOME'` unchanged with `{}`.
  - `expands EVAL_RUNNER`: `specVars({})` has `EVAL_RUNNER` ending with `/eval-runner`.
  - `does not expand a value twice`: `'${A}'` with `{ A: '${B}', B: 'x' }` gives `'${B}'`.
  - `config wins over env, and a leading ~ expands`: `specVars({ vars: { REPO: '~/code', X: 'a~b' } }, { REPO: '/env' })` gives `REPO` = `${homedir()}/code`, `X` = `'a~b'`.
  - In `eval-runner/spec.test.ts`, `loadSpec reads the variables of the config`: write a spec with `"repo": "${REPO}"` and `SESSION_EXPLORER_CONFIG` pointing to a temp config `{ "vars": { "REPO": "<tmp repo>" } }`; `loadSpec(path).task.repo` equals the temp repo.

- [ ] **Step 2: Run** `node --test eval-runner/vars.test.ts eval-runner/spec.test.ts` — Expected: FAIL (`expandVars` not defined, the spec test fails on `${REPO}`).

- [ ] **Step 3: Implement** `expandVars` and `specVars` in `eval-runner/vars.ts`; extend `Config` in `context-tracer/tracer.ts`; in `loadSpec`, call `expandVars(raw, specVars(loadConfig()), path)` after `JSON.parse` and before `validateSpec`.

- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — Expected: all pass.

- [ ] **Step 5: Commit** `git commit -m "feat(eval-runner): expand config variables in specs"`

### Task 2: descriptions in specs, out of the cache key

**Files:**
- Modify: `eval-runner/spec.ts` (types `Spec`, `Config`, `CommandGrader`, `PatternGrader`; the allowed-key lists of `spec.task`, `spec.configs[]`, `spec.graders[]`), `eval-runner/cache.ts` (`cacheKey`), `eval-runner/spec.test.ts`, `eval-runner/cache.test.ts`

**Interfaces:**
- Produces: `Spec['task'].summary?: string`, `Config.description?: string`, `description?: string` on both grader kinds. Each is a non-empty string when set.

- [ ] **Step 1: Write the failing tests:**
  - `spec.test.ts` `accepts a task summary and config and grader descriptions`: `validateSpec` keeps the three values.
  - `spec.test.ts` `rejects an empty description`: `description: ''` throws matching `/spec\.configs\[0\]\.description/`.
  - `cache.test.ts` `a summary or a description does not change the cache key`: `cacheKey` of a spec and of the same spec with `task.summary` and `configs[0].description` are equal.

- [ ] **Step 2: Run** `node --test eval-runner/spec.test.ts eval-runner/cache.test.ts` — Expected: FAIL (unknown key `summary`).

- [ ] **Step 3: Implement**: add the keys and types; in `cacheKey`, drop `summary` from the task and `description` from the config before hashing.

- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — Expected: all pass.

- [ ] **Step 5: Commit** `git commit -m "feat(eval-runner): describe tasks, configs and graders"`

### Task 3: generic review graders (Claude and Codex)

Port `review-lite.mjs` and `review-codex.mjs` from the owner's private suite folder (its path is in the owner's local handoff, not in the repository). Keep their behavior; remove the project-specific sentence about the seven shapes of a named section, which becomes the `REVIEW_SECTIONS` parameter.

**Files:**
- Create: `eval-runner/graders/review-prompt.mjs`, `eval-runner/graders/review.mjs`, `eval-runner/graders/review-codex.mjs`, `eval-runner/graders.test.ts`

**Interfaces:**
- `review-prompt.mjs` exports `buildPrompt(diff: string, { rules?: string, sections?: string[] }): string` and `parseFindings(text: string): Finding[]` (the last `{"findings"` object of the text; throws `Error('no findings object in the answer')`).
- `review.mjs` env: `EVAL_DIFF` (required), `REVIEW_MODEL` (default `opus`), `REVIEW_RULES` (default: the "Code Review Rules" section of the root `AGENTS.md`, or of `CLAUDE.md` when there is no `AGENTS.md`, and the `AGENTS.md` of each folder the diff touches), `REVIEW_SECTIONS` (comma list of headings; for each test the diff adds or changes, the prompt asks to check each assertion against each listed section, one at a time). Runs `claude -p --output-format json --model <m> --allowedTools "Read Grep Glob Bash(git diff:*) Bash(git log:*) Bash(git show:*)" --disallowedTools "Edit Write NotebookEdit"`, prompt on stdin. Prints `{"findings", "costUsd": total_cost_usd}`.
- `review-codex.mjs` env: the same, plus `CODEX_MODEL` (optional). Runs `codex exec --sandbox read-only --ephemeral --skip-git-repo-check --output-last-message <tmp file> -`. `costUsd` is 0.

- [ ] **Step 1: Write the failing tests** in `eval-runner/graders.test.ts`, with fake `claude` and `codex` scripts in a temp folder put first on `PATH`; each fake writes its argv and stdin to a file and prints a canned answer:
  - `buildPrompt lists each section to check`: with `sections: ['## A', '## B']`, the prompt contains `"## A"` and `"## B"`; without sections, it contains neither word "section to check".
  - `parseFindings takes the last findings object`: text `'x {"findings":[1]} y {"findings":[{"file":"a","line":1}]}'` gives `[{ file: 'a', line: 1 }]`.
  - `review.mjs prints the findings and the cost of claude`: fake answer `{"result": "ok {\"findings\":[{\"severity\":\"important\",\"file\":\"a.ts\",\"line\":3,\"rule\":\"r\",\"summary\":\"s\"}]}", "total_cost_usd": 0.42}`; stdout parses to one finding and `costUsd: 0.42`; argv holds `--model` `sonnet` when `REVIEW_MODEL=sonnet`.
  - `review-codex.mjs reads the last message file`: fake codex writes `{"findings":[]}` to the `--output-last-message` path; stdout is `{"findings":[],"costUsd":0}`; argv holds `--sandbox` `read-only`.
  - `a missing CLI is an error that names it`: `PATH` without the fake; `review.mjs` exits 1, stderr matches `/claude/`, stdout is empty.

- [ ] **Step 2: Run** `node --test eval-runner/graders.test.ts` — Expected: FAIL (modules not found).

- [ ] **Step 3: Implement** the three modules.

- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — Expected: all pass.

- [ ] **Step 5: Commit** `git commit -m "feat(eval-runner): generic review graders for claude and codex"`

### Task 4: generic mutation grader

Port `mutation.mjs` from the private suite folder. Replace the hard-coded package folder and file filters with parameters. It supports packages that run tests with vitest and have a Stryker config; it says so in its error otherwise.

**Files:**
- Create: `eval-runner/graders/mutation-lib.mjs`, `eval-runner/graders/mutation.mjs`
- Modify: `eval-runner/graders.test.ts`

**Interfaces:**
- `mutation-lib.mjs` exports:
  - `addedLines(patch: string): Map<string, Set<number>>` — added line numbers in the new file, per changed file; deleted files left out (port `parseExact`).
  - `lineRanges(lines: Set<number>): [number, number][]` — sorted, merged when adjacent.
  - `selectFiles(added, { pkg: string, source: RegExp, exclude?: RegExp, test: RegExp }): { tests: string[], mutate: string[] }` — paths under `pkg`; `mutate` entries are `<path relative to pkg>:<a>-<b>`.
  - `findingsOf(report, added): Finding[]` — one finding per `Survived` or `NoCoverage` mutant on an added line; `severity: 'important'`, `rule: 'surviving mutant' | 'no coverage'`, `summary: '<mutatorName>: <replacement>'`.
- `mutation.mjs` env: `EVAL_DIFF` (required), `MUTATION_PACKAGE` (default `.`), `MUTATION_SOURCE` (regex on the path relative to the package, default `^src/.*\.(ts|js|svelte)$`), `MUTATION_EXCLUDE` (regex, optional), `MUTATION_TEST` (regex, default `\.(test|spec)\.[cm]?[jt]s$`), `MUTATION_STRYKER_CONFIG` (default `stryker.config.json`), `MUTATION_VITE_CONFIG` (default `vite.config.ts`), `MUTATION_TIMEOUT_SEC` (default 900). The temp folder, the Stryker run, the cleanup in `finally` and the timeout kill of the process group stay as in the private version.

- [ ] **Step 1: Write the failing tests** in `eval-runner/graders.test.ts`:
  - `addedLines counts added lines across hunks and skips deleted files`: a patch with two hunks in `pkg/src/a.ts` (added lines 3 and 10) and one deleted file gives `Map { 'pkg/src/a.ts' => Set {3, 10} }`.
  - `lineRanges merges adjacent lines`: `{5, 1, 2, 3}` gives `[[1, 3], [5, 5]]`.
  - `selectFiles keeps sources under the package and the agent tests`: with `pkg: 'pkg'`, `exclude: /\/components\//`, files `pkg/src/a.ts`, `pkg/src/components/b.ts`, `pkg/src/a.test.ts`, `other/src/c.ts` give `tests: ['pkg/src/a.test.ts']`, `mutate: ['src/a.ts:3-3']`.
  - `findingsOf keeps survived and no-coverage mutants on added lines`: a Stryker report with one `Killed`, one `Survived` on an added line, one `Survived` on another line, one `NoCoverage` gives 2 findings with the rules above.
  - `mutation.mjs without a Stryker config exits 1 and says so`: in a temp folder with a diff that adds a source and a test, stderr matches `/stryker\.config\.json/` and the exit code is 1.

- [ ] **Step 2: Run** `node --test eval-runner/graders.test.ts` — Expected: FAIL on the new tests.

- [ ] **Step 3: Implement** both modules.

- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — Expected: all pass.

- [ ] **Step 5: Commit** `git commit -m "feat(eval-runner): generic mutation grader"`

### Task 5: example suite and docs

**Files:**
- Create: `eval-runner/examples/suite/format-dollars.json`
- Modify: `README.md` (sections: configuration file, spec reference, graders)

**Interfaces:**
- The example: the task of `eval-runner/examples/format-dollars.json` with `repo` `${EVAL_RUNNER}/..`, acceptance `node "${EVAL_RUNNER}/examples/check-format-dollars.ts"`, configs `baseline` and `terse-claude-md` (`claudeMd.file` `${EVAL_RUNNER}/examples/terse.md`), a `task.summary` and a `description` on each config, and the grader `review` with `command: node "${EVAL_RUNNER}/graders/review.mjs"`, `blind: true`, `timeoutSec: 900`, a `description`, and `budget.gradersUsd: 3`.

- [ ] **Step 1: Write the failing test** in `eval-runner/spec.test.ts`: `the example suite loads without a config`: `loadSpec('eval-runner/examples/suite/format-dollars.json')` with an empty temp config; `task.repo` is the repository root; `configs` have descriptions.
- [ ] **Step 2: Run** `node --test eval-runner/spec.test.ts` — Expected: FAIL (file missing).
- [ ] **Step 3: Write** the example file and the README text: the `suites` and `vars` keys with the example of the spec; `${NAME}` rules (uppercase, `EVAL_*` runtime names kept, error on a missing name, `EVAL_RUNNER`); the three description fields; the three graders with their environment parameters.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`, then `node eval-runner/run.ts eval-runner/examples/suite/format-dollars.json --dry-run` — Expected: all pass, and the dry run prints the plan.
- [ ] **Step 5: Commit** `git commit -m "docs(eval-runner): example suite and portable spec reference"`

### Task 6: move the owner's private suites to the generic parts

Local work, outside the repository and not committed. Its steps are in the owner's local handoff: replace the absolute paths of the private specs with `${NAME}` variables, point them to the graders of Tasks 3 and 4, add descriptions, dry-run every spec, and check that the cache keys and the mutation counts are unchanged.
