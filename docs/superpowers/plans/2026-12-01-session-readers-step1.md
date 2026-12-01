# Session readers, step 1

Design: `docs/superpowers/specs/2026-12-01-multi-agent-design.md`. Step 1 moves the Claude Code reading behind one contract. No number changes.

1. Extract `buildSessions` and `traceSessions` from the two `main` functions, with `root`, `days`, `projects` and `now` as inputs. No other change.
2. Record a golden output from that commit, on synthetic sessions: two projects, subagents with and without a meta file, a cut last line, a session outside the window, a rejected project.
3. Add `readers/`: the contract and the Claude Code reader. The two functions use it. The golden files do not change.
4. Compare the output on the real sessions before and after, with hashes and counts only.

Differences from the design:

- `SessionRef` carries `project`, the Claude Code folder name. The folder name cannot always be rebuilt from the working directory.
- `--agent`, the id prefix, `unknown` and `problems` come with Codex. One reader cannot test them.
