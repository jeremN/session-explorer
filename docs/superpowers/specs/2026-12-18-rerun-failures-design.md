# "Relancer les échecs": framing

Status: decided on 2026-12-18 (see the end). No code yet.

## The problem

The mockup has a "Relancer les échecs" button on a finished campaign. "Échec" can name five different records. Some
of them say something about the agent, and some do not. A rerun of the first kind changes the measure. A rerun of the
second kind repairs it.

## What a failed run can be

Each row is a `RunRecord` (`eval-runner/stats.ts`) in the `eval.json` of a spec, in the campaign directory.

| # | Record | Meaning | Says something about the agent? | Remedy that exists |
|---|---|---|---|---|
| 1 | `acceptance.passed: false`, no `infra` | The hidden tests fail on the agent diff. | Yes. It is the result. | None. Never rerun. |
| 2 | `acceptance.infra: true` | The check failed before it judged the diff: infra exit code, container or clone that could not be made. | No. The agent work exists in `diff.patch`. | `recheck.ts`: runs the check again on the saved diff, without the agent. Free of agent cost. |
| 3 | `status: 'error'` | The agent process failed: non-zero exit, `isError`. A transient cause (overloaded API, signal) was already retried `retries` times (#143). | Mixed. A crash of the agent is a result; an API outage is not. The record does not keep the `transient` flag. | None. |
| 4 | `status: 'timeout'` | The agent used its whole `timeoutSec`. | Yes. Slowness is a result. | None. Never rerun. |
| 5 | `status: 'skipped'`, note `the campaign budget would pass` | The run never started. | No. | `--resume` does not take it: only `interrupted` records run again (`campaign.ts:318`). |

`interrupted` records are not failures: `--resume` and the "Reprendre" button already run them again.

## The rule I propose

1. **Never rerun rows 1 and 4.** A new sample that replaces a failed one raises the pass rate by selection. The
   campaign report would compare a config with its failures removed against a reference with its failures kept.
2. **Row 2: recheck, do not rerun.** `recheck.ts` already does it, keeps the old acceptance in `rechecked.previous`,
   and costs no agent run. The button calls it on the runs with `acceptance.infra`.
3. **Row 3: rerun only the transient ones.** Add a field to `RunRecord`: `transient: true` when `run.ts:253` set it
   and the retries ran out. `harness/v1` only gains a field. Old records without the field are not rerun.
4. **Row 5: rerun on a new cap.** These runs never started; running them is a resume with more budget, not a rerun.

## Mechanism

- **Runner.** `campaign.ts --resume DIR --rerun infra` drops, before the plan, the records of rows 3 (transient) and
  5, as it drops `interrupted` records now. Same run ids, so the report pairs stay. The replaced record moves to a
  new `replaced` array of the eval (field added, never removed): the report can say "3 runs rerun after an outage".
- **Recheck.** The launcher calls `recheck.ts <evalDir> --runs <ids>` for the row 2 runs of each spec.
- **Launcher.** No new start route. `plan` and `start` accept `{ resume: id, rerun: 'infra' }`. Today a resume
  starts with no plan and no confirm; a rerun must go through both, with the key of its plan, like a new campaign.
- **Viewer.** On a finished campaign, a button "Relancer N runs en panne", shown only when N > 0. It opens the
  confirm panel: the runs by row, the max spend, the budget left. "Lancer la campagne" stays the only start.
- **Report.** The campaign report names the rerun and rechecked runs.

## Cost

- Recheck: no agent spend; a container and the check command per run.
- Rerun: at most `perRunUsd` per run. The campaign cap still holds: `spentBefore` already counts the failed runs, so
  a rerun can be refused by the cap.

## Decisions (2026-12-18)

1. The button takes rows 2, 3 (transient only) and 5. Rows 1 and 4 are never rerun.
2. A rerun stays under the campaign cap. When the cap leaves no room, the confirm panel says so and nothing starts.
3. A replaced record moves to `replaced`. It is never overwritten.
4. Order, one PR each: the `transient` field, then the recheck from the viewer, then the rerun through plan and confirm.
