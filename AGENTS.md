# Rules for agents and contributors

These rules apply to every change in this repository. The README tells what the tools do. This file tells how to change them.

## Before you push

Run `pnpm check`. It runs the type check, the lint (Biome), the import rules, the dead code check (knip) and the tests. The CI runs the same checks in three jobs: `typecheck` (type check and lint), `boundaries` (import rules and dead code), `test`.

- knip fails on a file, an export or a dependency that nothing uses. Delete the dead code. Do not export a name that only its own file uses.
- A new entry point (a script that a hook, a container or a browser starts) goes in `entry` of `knip.json`.
- `biome.json` turns off the rules that fight a deliberate idiom of this code: `??=` in an expression, control characters in a sanitizer, `${NAME}` in a spec string. Do not turn off another rule to pass the lint: fix the code.

## Layout and import direction

| Folder | What it holds | It can import |
|---|---|---|
| `core/` | What every tool shares: value checks, config file, format versions | `core/`, `node:` |
| `readers/` | One reader per agent: turns the files of the agent into rows | `core/`, `readers/` |
| `context-tracer/` | Brain search before edit, command classification | `core/`, `readers/` |
| `session-explorer/` | Session analysis (behavior, waste, expectations), viewer, server | the folders above |
| `eval-runner/` | Runs, grades, campaigns | the folders above, `session-explorer/` analysis |
| `hook-heartbeat/` | Hook trace check | `core/`, `readers/`, `context-tracer/` |
| `cache-warn/` | Hook: warning before a cold cache | `core/`, `session-explorer/` prices |
| `log-archive/` | Compressed copy of the session files of each agent | `core/`, `readers/` paths |

- `.dependency-cruiser.cjs` holds the rules. `pnpm deps` checks them. Do not add a rule exception: fix the import.
- Known violation: `session-explorer/launcher.ts` imports `eval-runner/`. Do not add another one.
- Do not add a root folder without a written decision in `docs/`.

## Dependencies

- The only runtime dependency is zod. Code imports only `node:` modules, `zod` and files of the repository. Do not add a runtime dependency without a written decision in `docs/`.
- Check a value from a file (config file, spec, eval.json) with a zod schema and `parseOrThrow` from `core/zod.ts`. Give each field a message that tells what it must be. Do not write a new validator by hand.
- A development tool (type check, lint, import rules, dead code check) can be a devDependency. Pin the exact version. Use a version that is at least two weeks old.
- Use pnpm, not npm, in commands, docs, tool messages and CI.

## Code

- TypeScript runs with Node type stripping. Use only erasable syntax: no `enum`, no `namespace`, no parameter properties.
- No `any`: Biome fails on it. A file format gets a zod schema. A transcript line, which has no fixed format, is a `Line` from `core/guards.ts`: the only `any` of the repository. Read its fields with `isObject`, `text` and `count`.
- One copy of a helper. Before you write a small helper, search `core/` and the folder.
- A version string of a published file (`harness/v1`, `eval-runner/v1`) lives in `core/schema.ts` only. Add a field, never remove or rename one.
- `process.exit` only in the entry point of a command (its `main`). A library function throws or returns a result.
- A `catch {}` that ignores an error needs a comment that tells why.
- The config file is read with `readConfig()` from `core/config.ts`. A function that classifies tool calls takes the patterns as an argument: `knowledgeOf(config)` from the tracer. No module state.

## Tests

- Write the test first for a parser or a classifier: a transcript line, a spec field, a command.
- A test does not change meaning. If a change breaks a test, fix the code, or tell why the old behavior was wrong.
- Test fixtures hold invented values. Never copy a real transcript, a token, a path of a user or a name into a fixture.

## Words

Use one term for one concept, in code, comments, docs and messages.

| Term | Meaning | Not |
|---|---|---|
| session | One transcript of an agent, with its subagents | conversation, chat |
| task | The span from a user prompt to the first prompt after an edit | turn, request |
| step | One tool call, with its classes | action, event |
| step class | `test`, `types`, `lint`, `build`, `edit`, `install`, `git`, `explore`, `other` | category, type |
| spec | The JSON file of an eval: a task, configs, graders | test case, scenario |
| config | One agent setup in a spec (model, instructions, effort) | variant, profile |
| config file | `~/.config/session-explorer/config.json` | settings |
| run | One execution of one config of a spec | trial, attempt |
| eval | All the runs of a spec | experiment |
| campaign | Several specs and configs run under one budget | batch, suite |
| grader | A check of a run after the agent stopped | judge, scorer |
| expectation | A rule on the steps of a session or a run | assertion, constraint |
| verdict | The result of an expectation or a grader | outcome, score |
| reader | The module that reads the files of one agent | parser, adapter |

## Writing

- Comments, docs, error messages and commit messages use ASD-STE100 Simplified Technical English: one idea per sentence, active voice, 20 words at most for an instruction.
- A commit message is one conventional line, for example `fix(expect): give no verdict when a rule does not apply`.

## Private data

- Never read the content of `session-explorer/out/`, `eval-runner/out/` or a transcript to debug. Use a test fixture.
- Never print, log or commit a token. The runner redacts tokens from the run files: keep that.
