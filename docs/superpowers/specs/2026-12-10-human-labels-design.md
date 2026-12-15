# Human labels: agreement between a person and a grader

Status: design. Idea from the study of evaluation tools (Langfuse, MLflow, the Anthropic guide on agent evals): calibrate a grader against labels that a person gives.

## Problem

The calibration (`pnpm eval:calibrate`) measures a grader on seeded bugs with a known answer. A real eval has no answer key. On a real eval we cannot tell:

- if a run that the grader flags has a real defect;
- if a finding of the grader is real or false.

The hard calibration set showed that a person is needed: almost every grader remark on a "clean" case was a real defect that the answer key missed.

## Goal

- A person labels the grader output of a real eval, in the local viewer.
- One command gives, per grader, the agreement between the person and the grader on the runs: Cohen's kappa with a 95 % interval, and the four counts (both flag, grader only, person only, neither).
- The same command gives the share of the findings that the person marks real, with a 95 % Wilson interval.

## Non-goals

- No model call. No labels from a second grader.
- No label on a run without a grade: a label is on the output of a grader.
- No change to `eval.json` or to a grader.

## What a person labels

Two levels, both per run and per grader:

| Level | Question to the person | Verdict |
|---|---|---|
| run | Does the diff of this run have a real defect? | `defect` or `no-defect` |
| finding | Is this finding of the grader real? | `real` or `false` |

The run level gives the kappa: the person verdict against the `flagged` value of the grade. The finding level gives the share of real findings.

A label names its grade by the grade `id` (the cache key of the grade). A finding label also keeps a key of the finding: a hash of its file, line, sample and summary. When a person grades the run again, the id or the key changes. The label is then stale: the command counts it apart and does not use it.

A grade with no `flagged` value (an error, a timeout, a skipped run, or an "unknown" verdict) gives no pair for the kappa. The command counts these labels apart.

## Where the labels live

`labels.json` in the folder of the eval, next to `eval.json`:

```json
{
  "schema": "eval-runner/labels/v1",
  "evalId": "20261210-101500-demo",
  "labels": [
    { "run": "a-1", "grader": "review", "gradeId": "3f2a…", "level": "run", "verdict": "defect", "at": "2026-12-10T10:20:00.000Z" },
    { "run": "a-1", "grader": "review", "gradeId": "3f2a…", "level": "finding", "finding": 0, "key": "9c1e…", "verdict": "false", "note": "the null is checked at line 12", "at": "…" }
  ]
}
```

- A zod schema in `core/labels.ts` checks the file. `core/schema.ts` holds the version string.
- One label per run, grader and finding: a new verdict replaces the old one. A `null` verdict deletes the label.
- A label holds ids, a verdict, a date and an optional note of 200 characters at most. It never holds a transcript text or a finding text.
- The write goes to a temporary file, then a rename: a crash cannot leave half a file.

## How a person labels

The eval page of the viewer (`pnpm serve`) gets a "Correcteurs" panel. For each graded run and grader, it shows the verdict of the grader and its findings (severity, file, line, summary), with:

- two buttons for the run: "défaut réel" and "pas de défaut";
- two buttons for each finding: "réel" and "faux";
- a field for the note.

The page reads `labels.json` as it reads `eval.json`. A button sends `POST /api/labels`.

### The write route

`POST /api/labels` takes `{ eval, run, grader, gradeId, level, finding?, key?, verdict, note? }`. The route is the only one that writes a file of the evals, so it checks more than the others:

- The token, the Host, the Origin and the `application/json` type, as for the other POST routes.
- `eval` is a relative folder of the evals root: no `..`, no absolute path, no backslash, no NUL. The real path of the folder must stay in the real path of the root, and the folder must hold an `eval.json`.
- The run, the grader and the grade id must exist in `eval.json`. For a finding, the index must exist and the key must match the current finding. Else the route answers 409: the page shows old data.
- The note is a string of 200 characters at most, without control characters.
- The route writes only `labels.json` in that folder.

## The command

```bash
pnpm eval:agreement <eval folder> [--json]
```

For each grader:

- the four counts on the runs: both flag, grader only, person only, neither;
- the observed agreement, and Cohen's kappa with a 95 % interval (normal approximation, clipped to [-1, 1]);
- the real findings out of the labelled findings, with a 95 % Wilson interval;
- the stale labels and the labels without a pair.

With fewer than 30 labelled runs, the command says that the interval is wide. When all the pairs have the same verdict, the kappa has no value: the command says so.

## Work queue and blind mode (2026-12-11)

The first version showed the verdict and the findings of the grader next to the buttons. A person who sees them first tends to agree: the kappa goes up for a bad reason. And on a campaign of 100 runs, the person needs to know which runs to label.

### Blind mode

- The panel shows one row per run, not one row per run and grader. The person gives one verdict on the run. The page sends it as one label for each grader of the run, with its grade id. `labels.json` does not change.
- By default, the panel hides the verdicts and the findings of the graders until the run has a label. Then it shows them, and the person labels each finding.
- A box turns the blind mode off. The browser keeps the choice (`localStorage`). The server keeps nothing new.

### Work queue

`pnpm eval:agreement <folder> --pick N [--seed S] [--force]` writes `label-queue.json` (`eval-runner/label-queue/v1`) in the folder. The folder is an eval, or a campaign: a folder of eval folders.

- It reads only the structured fields of `eval.json`: the run status, the diff counts and the grades. It never reads a transcript.
- It leaves out a run that did not end ok, a run with no changed file, and a run with no grader verdict. It prints the count of each reason.
- Stratum "disagreement": every run where two graders give a different `flagged` value. If there are more than N, it keeps N and counts the others.
- Stratum "random": a draw of the other runs, one run of each eval and config in turn, until the queue holds N runs.
- The draw uses a seeded generator (`mulberry32`, default seed 1): the same seed gives the same queue. The final order is shuffled, so the place of a run does not tell its stratum.
- Each entry is `{ eval, run, stratum }`. `eval` is the eval folder relative to the queue folder (`''` for the queue folder itself), so the queue stays valid when the evals root moves.
- The command refuses to replace a queue unless `--force`: a new draw changes the runs to label.

The viewer reads the queue of the eval folder, else the queue of its campaign. With a queue, the panel shows only the queued runs, in the queue order, with their place (`4/30`) and a link to the next run with no label. It shows the stratum of a run only after the run label: before, the stratum tells that the graders disagree.

### Agreement on a folder

On a campaign folder, `pnpm eval:agreement` adds up the tables of its evals, then computes the kappa again. With a queue:

- the kappa counts only the "random" stratum, because the disagreement runs are chosen on purpose;
- for the "disagreement" stratum, the command gives per grader the runs where its verdict is the verdict of the person;
- the labelled runs outside the queue are counted apart.

## Steps

1. `core/labels.ts`: schema, read, upsert. Tests first.
2. `eval-runner/agreement.ts`: kappa, counts, CLI. Tests with known values.
3. `POST /api/labels` in `session-explorer/api.ts`. Tests: no token, path traversal, unknown run, stale key, long note.
4. The "Correcteurs" panel in the viewer.
5. README section "Label grader output by hand".

## Revision 2026-12-15: relevance of each finding

The first session gave "no defect" on all 30 runs of a campaign, while the graders flagged nearly all of them. The person found the run verdict subjective: a defect in the code is a matter of opinion. What the person can decide is whether a finding deserves an action.

- A finding label is now `relevant` or `not-relevant`, with an optional `reason`: `rare`, `theoretical` (only a bot or an agent triggers it), `false`, `off-topic`. The verdicts `real` and `false` of the first version stay readable: `real` counts as relevant.
- The panel no longer asks a run verdict and has no blind mode: nobody can judge a finding without reading it. A run is complete when every finding of its ok grades has a label. The person flags a complete run when one finding of any grader is relevant.
- The report gives per grader the share of relevant findings, the reasons of the others, and the kappa between the grader verdict and the person flag on complete runs. The person judges only what the graders raised: the report measures precision, not recall.
- The run labels of the first version stay in `labels.json` and are reported apart, under "Old run labels".
