# Eval launcher: run and understand evals from the viewer

Date: 2026-11-29. Status: draft, for approval.

## Intent

A developer who knows nothing about evals must be able to do three things from the browser, without a terminal and without help:

1. Run an eval campaign on tasks and configs that already exist.
2. Understand what the campaign evaluates: the tasks, what each config changes, and how a run is judged.
3. Understand the result: which config wins, by how much, how sure the result is, and why a run failed.

Today a campaign needs hand-written JSON (a spec per task, a campaign file) and `pnpm eval:campaign`. The viewer only reads results, and it shows them in statistics jargon (p, IC 95 %, Fisher, findings per run).

The users are the owner of the repository and other developers of the same team, each on their own machine.

## Goals

- One page, "Lancer", that starts a campaign from suites and configs that exist on the machine.
- A cost estimate and an explicit confirmation before any spend.
- Live progress, and a stop button.
- A plain-language verdict and a glossary on the result pages.
- A "what is evaluated" panel and the names of the failing tests of each run.
- A generic tool: nothing in the public repository is specific to one company. Project-specific content (tasks, configs, paths) stays on the machine.

## Non-goals

- Creating a task from a merge request or a ticket. This is the next project (B). The launcher only reads existing specs.
- Testing one's own change (a new `AGENTS.md`, a skill) without writing a config. This comes after B.
- Sharing suites between developers. Each developer has their own suite folders. A shared private repository can come later, and the design does not block it.
- A server for several users, or any access from another machine.

## Anti-goals

These make the work a failure even if it runs:

- A spend without an explicit confirmation in the page, or a spend that another web page can trigger.
- Project-specific content (internal prompts, ticket numbers, absolute paths of a machine) in the public repository.
- A result page that still needs statistics knowledge to read.
- A launch that accepts a file path from the browser: the server only runs specs that it lists itself.

## Constraints

- No dependency. The viewer stays vanilla HTML, CSS and JS, with the kit in `viewer/ui.css` and `viewer/ui.mjs`. No framework and no build step.
- The server listens on `127.0.0.1` only. Transcripts never leave the machine.
- The campaign file format and `eval-runner/campaign.ts` stay the source of truth. The launcher writes a campaign file and runs the existing command. It does not reimplement the runner.
- `pnpm`, never `npm`, in commands, docs and messages.
- The page text is in French, like the rest of the viewer. Code, docs and commit messages are in English.

## Approaches

1. **A "Lancer" page in the viewer (chosen by the owner).** `pnpm serve` gains a few local actions: list the suites, start a campaign, follow it, stop it. The result pages gain the verdict, the glossary and the "what is evaluated" panel. One place for the whole path. Cost: the server stops being read-only, so its write actions need protection against other web pages.
2. **A terminal wizard, `pnpm eval:start`, and the viewer for reading.** Faster to build, and the server stays read-only. Rejected: the developer must use a terminal, which goes against "without knowledge".
3. **A separate app (React or similar).** Rejected without a sketch: the viewer is vanilla by an earlier decision, and nothing here needs a framework.

## Design

The work has three parts. Each part is one or more pull requests, in this order.

### Part 1: portable specs and generic graders

**Local config.** The existing file `~/.config/session-explorer/config.json` (or `$SESSION_EXPLORER_CONFIG`) gets two optional keys:

```json
{
  "suites": ["~/Code/my-evals/suites/hard", "~/Code/my-evals/suites/varied"],
  "vars": { "REPO": "~/Code/my-monorepo", "PNPM_STORE": "~/Code/my-monorepo/.pnpm-store" }
}
```

- `suites`: folders. A suite is one folder. Each `*.json` file in it that loads as a spec is one task of the suite. Other JSON files are ignored. A leading `~` expands to the home folder.
- `vars`: values for `${NAME}` in specs.

**Spec variables.** `loadSpec` expands `${NAME}` in every string of the spec, before validation. The value comes from `vars` of the config only. A name of the environment stays as it is, because it is shell text (`${PWD}`), and `$${NAME}` writes the text `${NAME}`. *(Changed at build time, after the review.)* The runner defines `EVAL_RUNNER`: the absolute path of the `eval-runner` folder. A `${NAME}` with no value is an error that names the variable and the file. `$NAME` without braces is left as is: shell commands in specs use it (`$EVAL_SPEC_DIR`). The cache key uses the expanded spec, so two machines with different paths do not share a key by accident.

**Descriptions.** Three new optional fields, plain text, one sentence each:

- `task.summary`: what the task asks, in user terms.
- `configs[].description`: what the config changes against a plain agent.
- `graders[].description`: what the grader checks.

The launcher shows them. Without a description, it shows the name and a note "pas de description".

**Generic graders.** They move to `eval-runner/graders/`, with their parameters in the environment or in arguments of the grader command. Their first versions exist in the owner's private suite folder. The builder ports them and removes what is project-specific: absolute paths, folder names, the name of a rules section. The output follows the existing grader contract (`{"findings": [...], "costUsd": n}` on stdout).

- `review.mjs`: one read-only `claude -p` pass over the diff, against the review rules of the repository. Parameters: the model (default opus), the rules files (default the root `AGENTS.md` and the `AGENTS.md` of each touched folder), and optional section names to check one by one.
- `review-codex.mjs`: the same prompt through `codex exec --sandbox read-only`.
- `mutation.mjs`: Stryker on the added lines, with only the tests of the agent. Parameters: the package folder, the globs of the files to mutate and to skip, and the pattern of a test file. It works for JS and TS projects that already have Stryker set up. It says so in its error when they do not.

A spec references them as `node "${EVAL_RUNNER}/graders/review.mjs" ...`. The project-specific hook (a Stop hook that checks tests against one section of a project's `AGENTS.md`) stays in the private suite folder. The project's own suites move to these generic graders and to `${REPO}` and `${PNPM_STORE}`.

**Example suite.** A new folder `eval-runner/examples/suite/` holds one short generic task with two configs and paths relative to `${EVAL_RUNNER}`, so a new user can try the launcher without a project of their own. The `format-dollars*` files stay where they are, outside the suite folder. *(Builder's call.)*

**One config loader.** `loadConfig` moves from `context-tracer/tracer.ts` to a small shared module that the tracer, the viewer server and eval-runner import. The campaign child reads the config itself, so a campaign started in a terminal and one started from the page expand the same variables. `campaign.json` saves the variables it used. `--resume` refuses to start when one of them changed, and names it. *(Builder's call.)*

### Part 2: the "Lancer" page and the server actions

**Two universes.** The header gets two top-level entries: **Observation** (the current Sessions and Gaspillage views) and **Évaluations**. Évaluations has three tabs: **Lancer**, **Résultats** (the current eval and campaign views), and **En cours**, visible only while a campaign runs.

**Lancer, top to bottom:**

```
Suite        [hard ▾]                      5 tâches
  ▸ search-cache          Mettre en cache les résultats de recherche…   vérifié par 12 tests cachés
  ▸ …                     (each row expands: prompt, hidden test files, acceptance command)
Configs      [x] harness          Le harnais actuel : AGENTS.md, skills, sandbox.
             [x] harness-hook     Le harnais, plus un contrôle des tests à l'arrêt.
             [ ] bare             Aucun fichier d'instructions.
Référence    (•) harness      ( ) harness-hook
Runs         [3] par config et par tâche
Correcteurs  [x] review   Une revue opus des règles d'AGENTS.md.   ≈ 0,75 $ par run
             (each grader can be unchecked)
Estimation   30 runs · ≈ 14 $ (max 25 $) · ≈ 1 h 30
[ Lancer ]
```

- The suite list comes from `suites` of the config. A suite with a spec that fails to load shows the file and its error, and its other tasks stay usable.
- The configs offered are the ones that every selected task has, by name. A config that only some tasks have is shown greyed out, with the names of the tasks that lack it.
- The reference defaults to the first selected config. The page needs two configs or more.
- The estimate, per config and task: the median `metrics.cost` of the earlier runs of that config on that task, else `budget.perRunUsd` of the spec. An earlier eval counts only when its spec path and its name are the same as the task's, so two tasks with one name do not mix. *(Builder's call.)* The same for time, with `wallSec`. Graders: the median `costUsd` of earlier grades of that grader, else `budget.gradersUsd` divided by the planned runs. The "max" comes from the runner itself: the server runs `campaign.ts <file> --dry-run --json` and shows the maximum spend that the runner computes, so the page never shows a figure the runner does not enforce. The campaign file gets `budget.usd` = the sum of `perRunUsd` of the planned runs, and `budget.gradersUsd` = the sum of `budget.gradersUsd` of the selected tasks. *(Builder's call; `--json` on the dry run is new.)*
- **Lancer** opens a confirmation panel inside the page (never `window.confirm`), with the maximum spend in large type. The campaign starts only from the button of that panel.

**Server actions.** `build.ts --serve` gains these routes. Everything else stays as today.

| Route | Does |
|---|---|
| `GET /api/suites` | The suites of the config: folders, tasks (name, summary, configs with descriptions, graders with descriptions, hidden test paths, acceptance command), load errors. Plus the estimate inputs: median cost and time per config and task. |
| `POST /api/campaigns` | Body: `{ suite, tasks: [names], configs: [names], reference, runs, graders: [names] }`. The server checks each name against its own listing, writes the campaign file to `eval-runner/out/campaigns/launcher/<id>.json`, and starts `node eval-runner/campaign.ts <file> --id <id>` as a child process. It answers `{ id }`. |
| `GET /api/campaigns/current` | The state of the running campaign: id, start time, the last 200 lines of its output, the runs done and planned, the spend so far (read from its `campaign.json`). `{ running: false, last: id }` when none runs. |
| `POST /api/campaigns/current/stop` | Body `{ now: bool }`. Without `now`, the server writes a stop file in the campaign folder: the runner starts no new run, lets the current runs end, runs the graders on them, and saves. This is the default button, "Arrêter après le run en cours". With `now`, the server sends SIGINT: the current runs stop, their spend is lost and the graders do not run; the page says so before the second button works. Then the page offers "Reprendre", which calls `POST /api/campaigns` with `{ resume: id }` and runs `--resume`. *(Builder's call; the stop file is a runner change.)* |

- **Runner changes, small and in the runner:** the campaign file gets an optional `graders: [names]` (only those graders run; an empty list is `--no-grade`); `campaign.ts` gets `--id <id>` (the id of the campaign folder, so the server knows where `campaign.json` is) and `--dry-run --json`. The campaign `name` is `launcher-<suite folder name, made lowercase with dashes>`. `order`, `concurrency` and `retries` keep the runner defaults (interleaved, 1, 1). *(Builder's call.)*
- One campaign at a time per server. A second `POST` answers 409 with the id of the running one.
- The child keeps running if the page closes. If the server stops, it writes the stop file: the current runs end and are saved, and no new run starts. A restarted server reads `campaign.json` and offers "Reprendre".

**Protection of the write routes.** Each `POST`:

- has a `Host` that the server allows (as today);
- has an `Origin` header equal to `http://127.0.0.1:<port>` or `http://localhost:<port>`;
- has `content-type: application/json`;
- carries the header `x-launch-token` with a random token. The server makes the token at start and writes it into the `index.html` it serves, as a `<meta>` tag. Another site cannot read that page, so it cannot know the token.

A request that fails one check gets 403 and spends nothing. The `GET /api/*` routes also need the token, because `/api/suites` shows prompts and local paths. The server now serves `index.html` from memory, with the token added; the other files stay as today. The current hash routes (`#evals/...`) keep working. *(Builder's call.)*

### Part 3: understand the result

**Verdict.** Each config row of a campaign gets one sentence before the numbers, built by a pure function from the report cell. For each measure (réussite, coût, appels, remarques of each grader):

- **net**: the 95 % interval excludes 0 and p < 0.05. "coûte 0,09 $ de plus par run".
- **tendance**: p < 0.20. "tend à baisser les remarques (−0,48 par run), à confirmer".
- **pas d'écart mesurable**: otherwise. "pas d'écart mesurable sur la réussite".

The sentence names the net results first, then the trends, and groups the measures with no difference in one clause. Example: « harness-hook coûte 0,43 $ de plus par run et tend à baisser les remarques (−0,48), sans écart mesurable sur la réussite ni les appels. » A last clause names the sample: « 25 runs contre 25 : un effet de moins de 20 points ne se verrait pas. » It uses the power figure when there is one.

**Glossary.** Each term in the numbers (réussite, référence, IC 95 %, p, remarques par run, puissance) gets a small "?" that opens a short definition from one shared glossary object. It is a kit primitive, so the other views can use it.

**What is evaluated.** The eval and campaign pages get a panel per task: its summary, its prompt (folded), the hidden test files, the acceptance command, and each grader with its description. Each config gets its description and a link to the edits patch when it has one.

**Why a run failed.** The runner saves the names of the failing tests in the run record (`acceptance.failed: string[]`). It reads them from the acceptance log with a parser for vitest and node:test output, or with the optional regex `task.acceptance.failedPattern` of the spec (first group = test name) for other runners. When nothing matches, it saves nothing, and the page shows the end of the log instead. *(Builder's call.)* The run table shows them, and the campaign cell shows the most frequent failing test per config.

## Tests

- Unit tests for: the variable expansion (missing variable, `$NAME` left as is, cache key on expanded values), the suite listing (bad spec, configs shared or not), the estimate, the route checks (Origin, token, content type, an unknown suite or task name, the 409), the verdict function (each level, the grouping, the sample clause), and the failing test parser.
- One end-to-end test with the fake agent of the existing tests: start a campaign through `POST /api/campaigns`, follow it through `GET /api/campaigns/current` until it ends, and check its `campaign.json`.
- A manual check in the browser, with a screenshot of each new view in light and dark mode.

## Left to the builder

- The exact layout inside the kit, the polling interval of "En cours", the folder names under `eval-runner/out/campaigns/`.
- How the estimate reads the earlier runs (a scan at each request, or a small index).
- The wording of the glossary entries, in the French register of the viewer.
- The split of each part into pull requests.
