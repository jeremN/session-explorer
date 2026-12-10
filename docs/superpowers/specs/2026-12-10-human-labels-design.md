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

## Steps

1. `core/labels.ts`: schema, read, upsert. Tests first.
2. `eval-runner/agreement.ts`: kappa, counts, CLI. Tests with known values.
3. `POST /api/labels` in `session-explorer/api.ts`. Tests: no token, path traversal, unknown run, stale key, long note.
4. The "Correcteurs" panel in the viewer.
5. README section "Label grader output by hand".
