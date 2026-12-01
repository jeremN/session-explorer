# Eval launcher, part 3: understand the result

**Goal:** A developer with no statistics knowledge reads which config wins, by how much, how sure the result is, and why a run failed.

**Spec:** `docs/superpowers/specs/2026-11-29-eval-launcher-design.md`, part 3.

**Global constraints:** as in part 2. No dependency, tests first, French page text, nothing specific to one company. Fixtures are synthetic.

## Pull request A: the runner saves the failing tests

- `eval-runner/testcount.ts`: `failedTests(output, pattern?)`, next to `countTests`. It reads the whole output, not the 64 KB log.
  - vitest: the ` FAIL  file > name` lines, and ` FAIL  file [ file ]` for a file that does not load.
  - node:test, spec reporter: the pairs `test at file:line:col` then `✖ name (duration)`. A `⚠` TODO is not a failure.
  - node:test, TAP: the `not ok` lines, without `# TODO` and `# SKIP`, without `failureType: 'subtestsFailed'`.
  - `pattern` (`task.acceptance.failedPattern`) replaces the parsers. Its first group is the name.
  - Names are unique, without control characters, 300 characters at most, 50 names at most.
- `eval-runner/check.ts`: `acceptance.failed` on a check that failed and is not an infra failure. Absent when no name is found.
- `eval-runner/spec.ts`: `task.acceptance.failedPattern`, a regex with one group or more. Absent when not set, so the cache keys stay. No change of the cache schema.
- README: the spec table and the run record.

## Pull request B: the viewer

- `viewer/verdict.mjs`: `verdictOf(name, cell)` gives one sentence.
  - net: the interval excludes 0 and p < 0.05. tendance: p < 0.20. Else no measurable difference. A difference of 0 is no difference.
  - Order: net, then trends, then one clause for the measures with no difference, then the sample.
  - Sample: with an observed pass-rate difference that is not net, the runs that `pass.power` gives (or more than 200). Else the smallest difference that a Fisher test shows (alpha 0.05, power 80 %), computed exactly by the report (`pass.visible`). No figure when the report has none. A first version used the arcsine approximation in the page: it said 20 points for 18 runs against 18, where Fisher needs 39 runs.
- `viewer/glossary.mjs`: the terms; `viewer/ui.mjs`: `help(key)`, a "?" button that opens a native popover. The page holds one popover per term.
- `viewer/evals.mjs`: the "Verdict" and "Ce qui est évalué" panels, the failing tests of each run and of each campaign cell.
- `index.html`: the campaign page reads the saved `eval.json` of each spec, not the live spec. The log of a run loads when it is opened.
- `build.ts`: the server also serves `acceptance.log` of a run, as `text/plain` with `nosniff`. Other files of the results stay refused.

## Differences from the design

- The "?" are on one line above each table, not in each cell: a cell holds five terms.
- `pass.power` is a number of runs, so the sample clause uses it as such. The "20 points" figure of the design comes from `visibleDiff`.

## Review focus

- A failing test name is text that the agent controls. It reaches `eval.json` and the page that holds the launch token: cleaned in the runner, escaped in the page. A test holds markup in a name.
- A result page of an older runner (no `failed`, no `summary`, no `findings`, no report) still renders.
- The interval of a real cell left 0 with p 0.057: a trend, not a net result.
- `acceptance.log` is served, `transcript.jsonl` and `a.html` are not.
