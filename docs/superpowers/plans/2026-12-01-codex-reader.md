# Codex reader, step 2

Design: `docs/superpowers/specs/2026-12-01-multi-agent-design.md`. Facts measured on 2120 files, with counts only.

1. `readers/codex.ts`: list and read, with tests on synthetic rows.
2. Build: `buildSessions` takes the readers. Config `prices` and `agents`, flag `--agent`. A bad flag stops the build before it deletes `out`.
3. Viewer: agent filter, agent label, and "inconnu" for what a session does not say.
4. Check on the real files: requests and tokens of the reader against the totals that Codex saved, numbers only.

Rules of the reader:

- A request is one `token_usage_record`, by `response_id`. No id is in two files. Without any record in the file, a request is the difference between two `token_count` totals.
- Commands come from `item_completed` when the file has a `CommandExecution`, else from `exec_command` calls. An `exec` call with no item of a tool hides its commands: `commands` is unknown.
- A row with `ordinal` under `subagent_history_start_ordinal` is a copy of the parent: it is left out.
- A fork with no such ordinal and no record gives nothing. Its requests and its commands are unknown.
- A file with a parent joins the root of its parents. All 699 parents were found, and 86 are nested. Without its root in the window, it is a session of its own.
- A row type that the reader does not know is counted as a problem. When more than half of the rows are unknown, the read fails.

Differences from the design:

- `prices` has the form of the `price` of an eval config: `cacheRead` is a share of `input`. No `cacheWrite`: Codex reported none in 48571 requests.
- The waste table, its total cost, and the tracer stay Claude Code only until step 4.
