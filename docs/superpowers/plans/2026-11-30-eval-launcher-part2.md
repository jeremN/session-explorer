# Eval launcher, part 2: the "Lancer" page and the server actions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A developer picks a suite, tasks, configs and graders in the viewer, sees the maximum spend, starts the campaign, follows it, stops it and resumes it.

**Architecture:** `campaign.ts` gets four small options and stays the only thing that runs agents. A new module `session-explorer/launcher.ts` lists the suites, computes the estimates, writes the campaign file and owns the single child process. `build.ts` routes `/api/*` to it behind one protection check. The page is a new vanilla module, `viewer/launch.mjs`, with pure render functions that `node:test` covers.

**Tech Stack:** Node ≥ 23.6 with type stripping, `node:test`, no dependency; vanilla HTML and JS with the viewer kit.

**Spec:** `docs/superpowers/specs/2026-11-29-eval-launcher-design.md`, part 2.

## Global Constraints

- No dependency. `pnpm test` passes after each task. `pnpm`, never `npm`.
- Nothing specific to one company in the repository.
- The viewer uses the tokens of `ui.css`, the kit primitives and small radii. No `window.confirm`. The page text is in French.
- No test starts a real agent. The tests give a fake child process or a fake `claude`.
- A campaign file without the new fields, and a call without the new options, behave as today.
- Each commit is one conventional line, with no body and no `Co-Authored-By` trailer.

## Deviations from the spec

- The spec says that the default of `retries` is 1. The runner default is 0. The launcher keeps the runner default.
- The resume check on changed variables comes from part 1 and is Task 2 here.

## Review Focus

- A second tab, or a double click on "Lancer": the second `POST` gets 409 and no second child starts. Two `POST` in the same tick count. Test in Task 4.
- A request with a missing, wrong or foreign `Origin`, `Host`, `content-type` or token: 403, no file, no child. Test in Task 5.
- A body that names a path (`"../x"`) or an unknown task, config, grader or suite: 400, no file, no child. Test in Task 4.
- A child that exits before it writes `campaign.json` (a bad spec, a missing Docker image): the page shows its last output and the exit code, not an endless "En cours". Test in Task 4.
- Prompt, summary and log text that holds HTML: escaped in the page. Test in Task 6.

---

### Task 1: runner options for the launcher

**Files:** Modify `eval-runner/campaign.ts`, `eval-runner/campaign.test.ts`, `README.md` (section Campaign).

**Interfaces — produces:**
- The campaign file accepts `graders?: string[]`. Only these graders of each spec run. `[]` runs none. A name that no spec has is a `SpecError` on `campaign.graders`.
- `--id <id>`: the campaign id and folder name. It must match `^[0-9]{8}-[0-9]{6}-[a-z0-9-]+$`. Refused with `--resume`, and when the folder exists.
- `--dry-run --json`: prints one JSON line and nothing else on stdout: `{ "id", "runs", "maxUsd", "gradersUsd" }`. `gradersUsd` is the sum of the caps the runner enforces, or `null` when a spec with a selected command grader has no cap.
- A file named `stop` in the campaign folder stops the campaign after the current runs: no new run starts, the graders run on the finished runs, the status saved is `interrupted` and the exit code is 130. `--resume` deletes the file first.

- [ ] **Step 1: Write the failing tests** in `campaign.test.ts`, with the existing fake exec:
  - `graders keeps only the named graders, and [] runs none`: a spec with graders `a` and `b`, `graders: ['a']`; only `a` is in the saved grades. With `[]`, no grade.
  - `an unknown grader is an error`: message contains `campaign.graders`.
  - `--id names the folder, and is refused when it exists, is malformed or comes with --resume`: exit code 2 in the three cases.
  - `--dry-run --json prints one line`: `JSON.parse(stdout)` equals `{ id, runs: 4, maxUsd: 4, gradersUsd: null }` for 1 spec × 2 configs × 2 runs at 1 $.
  - `a stop file ends after the current run and still grades`: the fake agent of run 1 writes `stop`; run 2 never starts; run 1 has a grade; status `interrupted`, code 130.
  - `--resume after a stop file runs what is left`: the second call runs the remaining runs and the file is gone.
- [ ] **Step 2: Run** `node --test eval-runner/campaign.test.ts` — Expected: FAIL on the six tests.
- [ ] **Step 3: Implement.** Use a second `AbortController` for the stop file, given to `schedule` only, so `runOne` never sees it. Check the file before each run starts and after each run ends. Today `interrupted` skips the graders: split it into `killed` (skip) and `stopped` (grade).
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): campaign id, grader choice, json dry run and stop file`

### Task 2: resume refuses changed variables

**Files:** Modify `eval-runner/vars.ts`, `eval-runner/vars.test.ts`, `eval-runner/campaign.ts`, `eval-runner/campaign.test.ts`.

**Interfaces — produces:** `usedVars(text: string, values: Record<string, string>): Record<string, string>` — the variables that the raw text names, without `EVAL_RUNNER`. `campaign.json` gains `vars?: Record<string, string>`.

- [ ] **Step 1: Write the failing tests:**
  - `usedVars keeps the names the text uses`: `'${REPO} $${X} ${HOME}'` with `{ REPO: '/r', X: 'x', OTHER: 'o' }` gives `{ REPO: '/r' }`.
  - `--resume stops when a variable changed, and names it`: exit code 2, stderr matches `/vars\.REPO/`, no agent starts.
  - `--resume of a campaign with no saved vars works`: an old `campaign.json` resumes.
- [ ] **Step 2: Run** `node --test eval-runner/vars.test.ts eval-runner/campaign.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): refuse a resume when a variable changed`

### Task 3: list the suites and estimate

**Files:** Create `session-explorer/launcher.ts`, `session-explorer/launcher.test.ts`.

**Interfaces — produces:**

```ts
type Task = { name: string; file: string; summary?: string; prompt: string; acceptance: string; hiddenTests: string[]; perRunUsd: number; gradersUsd?: number;
  configs: { name: string; description?: string; usd?: number; sec?: number }[];   // medians, absent without history
  graders: { name: string; description?: string; usd?: number }[] };
type Suite = { name: string; dir: string; tasks: Task[]; errors: { file: string; message: string }[] };
export function listSuites(config: Config, evalsDir: string): Suite[];
export function estimate(tasks: Task[], configs: string[], runs: number, graders: string[]): { runs: number; usd: number; sec?: number };
```

- A suite is one folder of `config.suites`, with a leading `~` expanded; its name is the folder name, with `-2` added to a duplicate. Its tasks are the `*.json` files directly in it. A folder that does not exist gives one error.
- Two files with the same spec name: the first one by file name is the task, the other one is an error that names both files.
- History: `eval.json` files one level (`out/<id>`) and two levels (`out/campaigns/<id>/<spec>`) deep. One counts when `spec.dir` and `spec.name` equal the task's. Skip runs with `cached`, and runs whose status is not `ok`.
- `estimate` uses `perRunUsd` without history. `sec` is absent when one selected config has no history. A grader with no history costs `gradersUsd / runs of the task`, or 0.

- [ ] **Step 1: Write the failing tests** for: the example suite; a spec that does not load beside one that does; a missing folder; a duplicate name; the median of 1, 2 and 9 $ is 2; an eval of the same name in another folder does not count; a cached run does not count; `estimate` with and without history; `estimate` with no grader.
- [ ] **Step 2: Run** `node --test session-explorer/launcher.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(session-explorer): list eval suites and estimate a campaign`

### Task 4: start, follow, stop and resume one campaign

**Files:** Modify `session-explorer/launcher.ts`, `session-explorer/launcher.test.ts`.

**Interfaces — produces:**

```ts
type Request = { suite: string; tasks: string[]; configs: string[]; reference: string; runs: number; graders: string[] };
type Current = { running: boolean; id?: string; startedAt?: string; log: string[]; done: number; planned: number; spent: number; exitCode?: number; resumable: boolean; last?: string };
export class LaunchError extends Error { status: 400 | 409 }
export function createLauncher(options: { suites: () => Suite[]; outDir: string; spawn?: Spawn }): {
  plan(body: unknown): Promise<{ maxUsd: number; gradersUsd: number | null; runs: number }>;
  start(body: unknown): Promise<{ id: string }>;      // also { resume: id }
  current(): Current;
  stop(now: boolean): void;
  close(): void;                                       // writes the stop file
};
```

- Every name is checked against the listing, and the path comes from the listing, never from the body. `runs` is an integer from 1 to 20. `configs` has two entries or more, present in every task.
- The file is `<outDir>/campaigns/launcher/<id>.json`. `budget.usd` is the sum of `perRunUsd` of the planned runs. `budget.gradersUsd` is the sum over the selected tasks, left out when it is 0. `writeCampaignIndex` must skip the `launcher` folder: it has no `campaign.json`, so it already does; add the test.
- `start` takes the single slot synchronously, before its first `await`, and releases it on an error.
- `resume` accepts only an id that is a folder of `campaigns/` with a `campaign.json` of status `interrupted`, or `running` with no live child.
- The child runs `process.execPath` with an argument array, never a shell, and `detached: true`, so it outlives a closed page and a stopped server. The output goes to `<outDir>/campaigns/launcher/<id>.log`; `current` reads its last 200 lines.
- After a server restart, `current` gives `last` and `resumable` from the newest `campaign.json`. A `running` campaign whose pid file (`launcher/<id>.pid`) names a live process is shown as running, and its slot is taken.

- [ ] **Step 1: Write the failing tests** with a fake `spawn`: a good start writes the expected file and arguments; the 400 cases of Review Focus; two `start` in the same tick give one id and one 409; a failed start releases the slot; a child that exits 2 with no `campaign.json` gives `running: false`, `exitCode: 2` and its log; `stop(false)` writes `stop`; `stop(true)` sends SIGINT; `resume` of a finished or unknown id is 400; a restart with a live pid keeps the slot.
- [ ] **Step 2: Run** `node --test session-explorer/launcher.test.ts` — Expected: FAIL on the new tests.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(session-explorer): start and stop one campaign from the server`

### Task 5: the protected routes

**Files:** Create `session-explorer/api.ts`, `session-explorer/api.test.ts`. Modify `session-explorer/build.ts` (`serve`).

**Interfaces:**
- Consumes: `createLauncher` (Task 4), `listSuites` (Task 3).
- Produces: `handleApi(request, response, { launcher, suites, token, port }): Promise<boolean>` (false when the path is not `/api/*`), and `withToken(html: string, token: string): string`, which adds `<meta name="launch-token" content="…">` before `</head>`.

Routes: `GET /api/suites`, `GET /api/campaigns/current`, `POST /api/campaigns/plan` (the maximum spend), `POST /api/campaigns`, `POST /api/campaigns/current/stop`.

- The token is 32 random bytes in hex, made at server start, and compared with `timingSafeEqual`. Every route needs it. A `POST` also needs the `Origin` and the `content-type`.
- A body over 64 KB is 413. A body that is not JSON is 400. Errors are `{ "error": "…" }` with no stack.
- `/` and `/index.html` come from memory with the token, with `cache-control: no-store` and `x-frame-options: DENY`, so another site cannot frame the launch button.

- [ ] **Step 1: Write the failing tests** on a real server on port 0: each missing or wrong check gives 403 and no call on the fake launcher; a good request of each route; 413; 400; 409; an unknown route is 404; a `GET` on a `POST` route is 405; the served page holds the token and the frame header; a static file is served as before.
- [ ] **Step 2: Run** `node --test session-explorer/api.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement.** Call `launcher.close()` on SIGINT and SIGTERM of the server.
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(session-explorer): protected routes for campaigns`

### Task 6: two universes and the "Lancer" page

**Files:** Create `session-explorer/viewer/launch.mjs`, `session-explorer/launch.test.ts`. Modify `session-explorer/viewer/index.html`, `viewer/ui.css`, `README.md`.

**Interfaces — produces (pure, return HTML strings):** `renderLaunch(suites, state)`, `renderTask(task)`, `renderConfirm(plan, state)`, `renderCurrent(current)`, and `sharedConfigs(tasks): { name, description?, missingIn: string[] }[]`.

- The header has two `.seg` groups: Observation and Évaluations; then Sessions and Gaspillage, or Lancer, Résultats and En cours. "En cours" is hidden unless a campaign runs or the last one ended in this server.
- Hash routes: `#launch` and `#running` are new. `#evals`, `#evals/…`, `#waste` and the session routes keep their meaning.
- The layout and the text are the mock of the spec. A change in the form recomputes the estimate without a request. "Lancer" calls `plan`, then shows the panel with the maximum spend in large type. Only the button of the panel starts the campaign; it is disabled after the first click.
- "Arrêter maintenant" shows the warning first, then works on the second click.
- The page polls `current` every 2 s while a campaign runs and the tab is visible, and stops after it.

- [ ] **Step 1: Write the failing tests:** `sharedConfigs` names the tasks that lack a config; a config that one task lacks is disabled; fewer than two configs disables "Lancer" with a reason; the reference defaults to the first selected config; a suite error shows the file and its message; `<b>` in a prompt, a summary and a log line is escaped; `renderConfirm` shows `maxUsd` plus `gradersUsd`, and "plafond des correcteurs non défini" for `null`; `renderCurrent` shows the exit code and the log of a failed start, and "Reprendre" when `resumable`.
- [ ] **Step 2: Run** `node --test session-explorer/launch.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Check in a browser** with a fake `claude` on `PATH`: start, follow, stop after the run, resume; a phone width of 375 px with no horizontal scroll; dark and light; the keyboard alone. Expected: no console error.
- [ ] **Step 6: Commit** `feat(session-explorer): page to launch an eval campaign`
