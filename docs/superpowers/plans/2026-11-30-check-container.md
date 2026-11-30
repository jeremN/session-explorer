# Checks and mutation in a container — Implementation Plan

> **For agentic workers:** execute task by task, test first. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Code from an agent diff gets no variable of the host that a spec does not name. With `task.container`, it runs in Docker with no network and no file of the home folder.

**Architecture:** `exec.ts` gets `cleanEnv`. A new module `eval-runner/check-container.ts` holds the argv, the image id and the hard-link guard. `check.ts` and `grade.ts` call one function, `runUntrusted`, which picks the host or the container. `run.ts` rebuilds the clone for a containerized check with `rebuildRun`, as `recheck.ts` does today.

**Tech Stack:** Node ≥ 23.6 with type stripping, `node:test`, the `docker` CLI. No dependency.

**Spec:** `docs/superpowers/specs/2026-11-30-check-container-design.md` (approved, with its six decisions).

## Global Constraints

- `pnpm test` passes after each task (`env -u OPENCODE_GO_API_KEY pnpm -s test` on a machine where this variable is set).
- No test needs Docker, except the one of Task 6, which is skipped without it. No test starts an agent or a model.
- A spec with no new field keeps its cache key and its grade key.
- No fallback to the host, in any path.
- Nothing specific to one company in the repository.
- Each commit is one conventional line, with no body and no `Co-Authored-By` trailer.

## Details the design left open

- `docker run` gets the image **id**, with `--pull never`, so the image that runs is the image of the key.
- `--entrypoint sh <id> -c <command>`: an entrypoint of the image cannot change the command.
- Mounts use `--mount type=bind,source=…,target=…[,readonly]`. A path with a comma is an error.
- The tmpfs mounts are `mode=1777,exec`: Docker mounts a tmpfs with `noexec` by default, and a tool can run a binary from `/tmp`.
- The hard-link guard runs once per clone, after the rebuild and before the first container. A container cannot link to a file outside its mounts.
- A second Ctrl-C kills the Docker client with SIGKILL, which leaves the container. The runner keeps the names of its live containers and removes them before it exits.
- The variable names of a pass list, and of `container.env`, match `[A-Za-z_][A-Za-z0-9_]*`.

## Review Focus

- The host path: a secret in the environment must not reach an acceptance command or a command grader. Setup and agents keep their environment.
- A grader with `container: true` and no `task.container`, at load time and through `eval:grade --spec`: an error, never a host run.
- `eval:recheck --spec` and `eval:grade --spec` on an old eval with a spec that adds `task.container`: the container is used.
- A failed or killed container leaves no container behind.
- Keys: the same key as today without the new fields. Golden values in the tests, computed before the change.

---

### Task 1: minimal environment

**Files:** Modify `exec.ts`, `exec.test.ts`, `spec.ts`, `spec.test.ts`, `check.ts`, `grade.ts`, `grade.test.ts`, `run.test.ts`.

**Interfaces — produces:**

```ts
// exec.ts
export type ExecOptions = { …; cleanEnv?: boolean; passEnv?: string[] };
export const HOST_ENV: readonly string[]; // the list of the design, part 1
export function cleanEnvOf(passEnv?: string[], env?: NodeJS.ProcessEnv): Record<string, string>;
// spec.ts
acceptance: { …; passEnv?: string[] }
CommandGrader: { …; passEnv?: string[] }
```

With `cleanEnv`, the child gets `{ ...cleanEnvOf(passEnv), ...env }`. An unset name is skipped.

- [ ] **Step 1: Record the golden keys.** In `cache.test.ts` and `grade.test.ts`, add one assertion with the literal `cacheKey` and `gradeKey` of a fixed spec, computed on the current code.
- [ ] **Step 2: Write the failing tests:**
  - `cleanEnv hides a host variable`: real `realExec('sh', ['-c', 'echo "[$CANARY]"'], { cleanEnv: true })` with `CANARY` set gives `[]`; with `passEnv: ['CANARY']` it gives the value; `PATH` and `HOME` stay.
  - `passEnv refuses a bad name` for both fields, on `spec.task.acceptance.passEnv` and `spec.graders[0].passEnv`.
  - `the acceptance command and a command grader do not see a host variable`, and see it when `passEnv` names it. Both with `realExec`.
  - `setup still sees a host variable`.
- [ ] **Step 3: Run** `node --test exec.test.ts spec.test.ts grade.test.ts run.test.ts cache.test.ts` in `eval-runner` — Expected: FAIL on the new tests, PASS on the golden keys.
- [ ] **Step 4: Implement.** `check.ts` and `runSample` pass `cleanEnv: true` and the `passEnv` of the spec. Nothing else changes.
- [ ] **Step 5: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 6: Commit** `feat(eval-runner): minimal environment for checks and graders`

### Task 2: the spec fields

**Files:** Modify `spec.ts`, `spec.test.ts`, `cache.ts`, `cache.test.ts`, `grade.ts`, `grade.test.ts`.

**Interfaces — produces:**

```ts
// spec.ts
export type CheckContainer = { image: string; memory: string; cpus: number; env: Record<string, string>; setup?: { command: string; timeoutSec: number } };
task: { …; container?: CheckContainer }
CommandGrader: { …; container?: true }
// cache.ts: cacheKey gets `imageId?: string`
// grade.ts: GradeTarget gets `imageId?: string`
```

- `memory` matches `^[0-9]+[mg]$`, default `4g`. `cpus` is a number above 0, default 2.
- `env` refuses `PATH`, `HOME`, `EVAL_*` and `DOCKER_*`.
- Errors: `acceptance.passEnv` with `task.container`; a grader with `container` and `passEnv`; a grader with `container` and no `task.container`; a pattern grader with `container`; a spec folder that is the home folder or a parent of it, after `realpath`.
- `cacheKey` adds `container: { ...task.container, imageId }` only when `task.container` is set. `gradeKey` adds it only for a grader with `container`.

- [ ] **Step 1: Write the failing tests:** each default, each error with its field name, the same golden keys as Task 1 without the fields, another key for another image id, another memory and another `env`, and an unchanged grade key for a grader without `container` in a spec that has `task.container`.
- [ ] **Step 2: Run** `node --test spec.test.ts cache.test.ts grade.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): spec fields for a check container`

### Task 3: the container module

**Files:** Create `eval-runner/check-container.ts`, `eval-runner/check-container.test.ts`. Modify `container.ts` (shared safety flags), `exec.ts` callers of `killLiveGroups` (`run.ts`, `campaign.ts`).

**Interfaces — produces:**

```ts
export type Mount = { path: string };  // read-only, at its own absolute path
export async function checkImage(exec: Exec, image: string, docker?: string): Promise<{ id: string } | { problem: string }>;
export function checkArgs(o: { container: CheckContainer; imageId: string; name: string; clone: string; user: string; command: string; mounts: Mount[]; env: Record<string, string> }): { args: string[]; env: Record<string, string> };
export async function hardLink(exec: Exec, clone: string): Promise<string | undefined>;
export type UntrustedResult = ExecResult & { infra?: string; note?: string };
export async function runUntrusted(exec: Exec, o: { command: string; clone: string; env: Record<string, string>; timeoutMs: number; passEnv?: string[]; container?: { spec: CheckContainer; imageId: string; name: string; mounts: Mount[]; docker?: string } }): Promise<UntrustedResult>;
export function removeLiveContainers(): void;  // synchronous, for the second Ctrl-C
```

- `checkImage` uses its own text for a missing image: it names the image and says that the runner does not build it. The text for a daemon that does not answer stays the one of `imageProblem`.
- `runUntrusted` without `container` is the host call of Task 1. With it: `docker run`, then `docker rm --force <name>` in a `finally`.
- The Docker client gets the host environment plus `container.env` and the `EVAL_*` variables. The argv holds `-e NAME` for each, and `-e HOME=/home/agent`.
- Exit 125 sets `infra`. Exit 137 without a timeout sets `note`. 126 and 127 change nothing.

- [ ] **Step 1: Write the failing tests**, with a fake `Exec`: the exact argv for an acceptance and for a grader; no value of `env` in the argv; `checkImage` for a found image, a missing one and a silent daemon; `hardLink` with a real linked file and with none; codes 125, 126, 127, 137 and a timeout with code 137; the container is removed after a success, a timeout and a thrown error; a comma in a mount path is an error; the live list is empty after each call.
- [ ] **Step 2: Run** `node --test check-container.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement.** Move `--cap-drop ALL`, `--security-opt no-new-privileges` and `--pids-limit 512` to one constant that `containerize` uses too. The argv of `containerize` does not change (its tests show it).
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): run a command in a check container`

### Task 4: the acceptance check

**Files:** Modify `check.ts`, `run.ts`, `recheck.ts`, `workspace.ts`, `stats.ts`, `campaign.ts`, and their tests. Create `eval-runner/check.test.ts`.

**Interfaces:**
- `RunRecord.acceptance` gains `note?: string`.
- `rebuildRun` gains `setupCommand?: { command; timeoutSec }`, used in place of `task.setup`.
- `Prepared` and `RunContext` gain `imageId?: string`.
- `rebuildForCheck(exec, …): Promise<{ problem?: string }>` in `check.ts`: rebuild with `container.setup ?? task.setup`, compare the diff counts with the record, then the hard-link guard. `run.ts` and `recheck.ts` share it.
- `changedManifest(patch: string): string | undefined`: the first `package.json`, `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock` or `npm-shrinkwrap.json` that the patch changes.

- `prepareEval` calls `checkImage` when `task.container` is set, also with `--dry-run`. A problem is exit code 2, before the first clone.
- `run.ts`: with `task.container`, the check runs in a new clone under `mkdtempSync(join(tmpdir(), 'eval-check-'))`, removed in a `finally`. The clone of the agent keeps its lifecycle, `--keep` included.
- A failed setup, a count that differs and a hard link give `{ exitCode: null, passed: false, timedOut: false, durationMs, infra: true, note }`. The run keeps its status.
- `recheck.ts --spec` takes `task.container` of the spec, or removes it when the spec has none. `recheck.ts` checks the image before the first clone.
- A failed check in a container whose patch changes a manifest has the note of the design, and no `infra`.

- [ ] **Step 1: Write the failing tests** with a fake `docker` on disk that records its argv and runs the command in the clone:
  - a file that the fake agent leaves in an ignored folder is absent from the check;
  - `container.setup` runs for the check, and `task.setup` for the agent;
  - each `infra` cause, with its note, and a run status that does not change;
  - the manifest note on a failure, none on a success;
  - a missing image: exit code 2 for `run`, `run --dry-run`, `recheck` and `campaign`, and no agent starts;
  - `recheck --spec` with a container on an old eval uses it;
  - without `task.container`, the argv of the acceptance is the one of today.
- [ ] **Step 2: Run** `node --test check.test.ts run.test.ts recheck.test.ts campaign.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): acceptance check in a container`

### Task 5: the command graders

**Files:** Modify `grade.ts`, `grade.test.ts`, `campaign.ts`, `run.ts`.

- A grader with `container` gets a clone with `container.setup ?? task.setup`, the hard-link guard, and `runUntrusted` with three read-only mounts: the spec folder, `eval-runner/graders/`, and the copy of the diff.
- A hard link, a failed setup or exit 125 is a grade with the status `error` and a note. An error is not cached, as today.
- `gradeRuns` calls `checkImage` once when a selected grader has `container`. `main` returns 2 on a problem. In a run or a campaign, the image id of `prepareEval` is used.
- `eval:grade --spec` takes `task.container` of the spec for this pass only; `eval.json` keeps its task.
- A selected grader with `container` and no `task.container`: exit code 2 in `main`, an error in `gradeRuns`.

- [ ] **Step 1: Write the failing tests** with the fake `docker`: the mounts and the names of two samples; a host grader in the same spec keeps the host path; `--spec` adds the container on an old eval; the missing image; the missing `task.container`; each `error` cause; a cached grade from the host is not reused.
- [ ] **Step 2: Run** `node --test grade.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat(eval-runner): command graders in a container`

### Task 6: real Docker test and README

**Files:** Create `eval-runner/check-container.docker.test.ts`. Modify `README.md`.

- The test needs `EVAL_DOCKER_TEST_IMAGE` (an image with `sh`, and `node`). Without it, it is skipped, so CI does not need Docker.
- It proves, with a canary: no read of a file of the home folder; no host variable; no socket to the host or to the internet; no write outside `/work`, `/tmp` and the home; no container left after a timeout.

- [ ] **Step 1: Write the test.** Run it without the variable — Expected: SKIP.
- [ ] **Step 2: Run** it with `EVAL_DOCKER_TEST_IMAGE` set to a local image — Expected: PASS. Then remove `--network none` and the mount limits by hand, one at a time, and see it FAIL. Put them back.
- [ ] **Step 3: Write the README:** the section on the check container, the minimal environment with `passEnv`, the requirements of an image, the pnpm notes of the design, the limits. Correct the sentence "The acceptance command still runs on the host".
- [ ] **Step 4: Run** `pnpm test` — Expected: all pass.
- [ ] **Step 5: Commit** `docs(eval-runner): check containers`

### Task 7: review, merge, then the private suites

- [ ] **Step 1:** One review of the whole branch by a reviewer that has not seen the work, with the Review Focus. Fix what is confirmed, test first.
- [ ] **Step 2:** Scan the diff for private content. Push, open the PR, merge when CI `test` is green.
- [ ] **Step 3 (local, not in the repository):** Build one image per task repository. Add `task.container` to the private specs, with the Linux install in `container.setup`. Keep a backup of the folder.
- [ ] **Step 4 (local):** For each spec, `eval:recheck --spec` on a copy of a saved eval, on the host and in the container. Expected: the same tests passed and the same total. A spec that differs stays on the host, and the reason is written down.
- [ ] **Step 5 (local):** Mutation in the container on the three mutation specs. Expected: the same findings as on the host. No model call in steps 3 to 5.
