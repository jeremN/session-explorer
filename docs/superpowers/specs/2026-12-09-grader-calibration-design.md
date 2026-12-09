# Grader calibration: seeded bugs and an answer key

Status: design, no code. Idea from gstack-evals ("seeded mistakes": a history, mutants and an oracle per task; false blockers reported beside recall).

## Problem

A grader such as `review.mjs` gives findings. The campaign report counts them, but nothing tells if the findings are right:

- A grader that misses a real bug gives a low count, and the report reads it as a good run.
- A grader that flags correct code gives a high count, and the report reads it as a bad run.

Today we cannot tell how many known bugs a grader finds (recall), or how many findings point at no bug (false findings).

## Goal

One command measures a grader on a set of cases with a known answer:

- the recall: the seeded bugs that the grader finds, out of all seeded bugs;
- the false findings: the findings that match no seeded bug, per case;
- the clean cases that the grader flags: a clean case has a correct change and no bug.

## Non-goals

- No automatic mutant generation in the first version. The cases are written by hand, as patches. Generated mutants (Stryker, as the `mutation` grader does) can come later.
- No model call to match a finding with a bug. The match is by file and line only, so it is free and repeatable.
- No change to `eval.json`, to the campaign report or to a grader.

## Input: the calibration file

```json
{
  "name": "review-toy",
  "task": { "repo": "../toy", "base": "main" },
  "graders": [{ "name": "review", "command": "node eval-runner/graders/review.mjs", "samples": 3 }],
  "tolerance": 3,
  "cases": [
    { "id": "off-by-one", "patch": "cases/off-by-one.patch", "bugs": [{ "file": "src/page.ts", "line": 14, "note": "limit + 1" }] },
    { "id": "clean-rename", "patch": "cases/clean-rename.patch", "bugs": [] }
  ]
}
```

- `task` and `graders` use the schemas of a spec (`spec.ts`). The same zod schema parses them.
- `patch`: a diff against the base, relative to the calibration file.
- `bugs`: the answer key. An empty list makes a clean case.
- `tolerance`: the line distance for a match. The default is 3.
- A test fixture holds invented code only, never a real bug of a private repository.

## How it runs: a calibration is an eval with no agent

The grade code already does all the work on an eval folder (`grade.ts`):

- it clones the repository at the base;
- it applies `runs/<id>/diff.patch`;
- it runs each grader with its samples, its budget and its container.

So `calibrate.ts` writes a synthetic eval folder:

- one run per case, with the status `ok`, and the case patch as `runs/<case>/diff.patch`;
- an `eval.json` with the task and the graders;
- the config name `calibration` on every run. The graders are blind by default, so the name does not reach them.

Then it calls `gradeRuns` and scores the findings. Each grader keeps its grade cache: a second pass with the same patch and the same grader costs nothing.

## Scoring

A finding matches a bug when it has the same file and a line within `tolerance` of the bug line. A finding without a line matches no bug, and counts as a false finding.

| Measure | Definition |
|---|---|
| Recall | Bugs with at least one matching finding, out of all bugs. With samples, a bug counts as found when more than half of the ok samples find it. |
| False findings | Findings that match no bug, per case, as a mean over the ok samples. |
| Clean flagged | Clean cases with at least one finding, out of the clean cases. |
| Severity | Recall per severity of the matching finding (`blocking`, `important`). |

The output gives each count with a 95 % Wilson interval. With 10 cases the interval is wide, and the output says so.

## Output

- Text on stdout: one block per grader, then one line per case (found, missed, false findings).
- `calibration.json` in the output folder, with the schema `eval-runner/calibration/v1` in `core/schema.ts`.
- The synthetic eval folder stays. The viewer can open it like any eval, to read the findings.

## Cost

- No agent runs. The cost is the grader calls: cases x samples x graders.
- For example, 12 cases, 3 samples, `review` on haiku: about 36 calls at about 0.002 $, so under 0.10 $. On opus, about 36 x 0.15 $, so about 5 $.
- The graders budget of the file (`budget.gradersUsd`) is required. A run stops at the cap and marks the missing samples as `budget`, as today.

## Steps

1. The parser of the calibration file and the scoring, as pure functions, with tests on fixtures and a fake grader. No cost.
2. `calibrate.ts`: write the synthetic eval, call `gradeRuns`, score, and print. Test it end to end with a fake grader command (a `.mjs` that prints fixed findings). No cost.
3. A first set of cases on the public toy repository: about 8 seeded bugs and 4 clean changes. No cost.
4. A real run of `review` and `review-codex` on that set. **This is a paid run: ask for a go first.**

## Open questions

- Matching by line can fail when a grader names the line of the caller, not of the bug. If step 4 shows this, add an optional `lines: [from, to]` range to a bug.
- A finding of severity `important` on a clean case: is it a false finding, or a fair note? For the first version it counts as a false finding, and the output gives it by severity.
