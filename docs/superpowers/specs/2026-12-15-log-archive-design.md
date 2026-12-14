# Log archive (decision, 2026-12-15)

## Problem

An eval that runs for months needs the sessions of its runs and of the person. Each agent can delete its own session files:

- Claude Code deletes a transcript older than `cleanupPeriodDays` (30 days by default) when it starts.
- A Grok CLI changelog mentions a 30-day cleanup, with no detail.
- Codex and opencode document no automatic removal, but a person or a tool can remove the files.

## Decision

- A new root folder `log-archive/` holds one command, `pnpm archive-logs`. It is a tool of its own: it reads no session and does no analysis. It imports only `core/` and the path functions of `readers/`.
- The command copies each stable session file (no change for 2 days) to `~/Archives/agent-logs/<agent>/<path>.zst`. A file that changes later is copied again. The archive never removes a copy.
- opencode keeps its sessions in one SQLite database. The command takes a weekly `sqlite3 .backup` snapshot and keeps the 8 newest. The removal of an older snapshot is the only removal in the archive.
- Compression uses zstd from `node:zlib`. There is no new dependency.
- A launchd job runs the command every day at 03:30. `--print-plist` writes the job file for the checkout.

## Not done

- A copy outside this computer. The archive is on the same disk as the sources.
- An index or a search of the archive.
