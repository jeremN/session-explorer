# Run the Claude agent and the review graders in a container

## Intent

The check container (2026-11-30) runs the code of an agent diff without the secrets of the host. Two parts still run on the host: the Claude Code agent and the review graders. Both need a login and the network, so the first design left them out.

The Claude agent works with `sandbox: true`, the sandbox of Claude Code. That sandbox runs on the host, with the home folder of the owner. A container gives the same boundary to every agent: the clone, a private home and a filtered network.

The owner chose the login (2026-12-04): a long-lived token from `claude setup-token`, on the subscription of the owner, in `CLAUDE_CODE_OAUTH_TOKEN`.

## Goals

- A Claude config with `container: true` runs `claude -p` in the agent image. The container sees the clone, a private home and the hosts of the allow list. It sees nothing else of the host.
- The login goes into the container as a variable (`docker run -e NAME`). Its value is never in a file, in the argv or in the results.
- The review graders (`review`, `review-codex`) can run in the same image, with a read-only clone.
- A config with no new field keeps its cache key and runs on the host as today.

## Non-goals

- The macOS login of Claude Code. It is in the keychain, and a Linux container cannot read it. The runner never reads the keychain.
- An API key login (`ANTHROPIC_API_KEY`). The owner chose the subscription token. The variable can come later with the same mechanism.
- Grok in a container. The image holds no Grok.

## Anti-goals

- A Claude container config that falls back to the host when the token or Docker is missing.
- A run in a container and a run on the host under the same cache key.
- A token in `events.jsonl`, `diff.patch`, `transcript.jsonl`, `eval.json` or a grader prompt.

## Current state

- `container.ts` runs Codex and opencode: a private home at `/home/agent`, the clone at `/work`, an internal network and a proxy with an allow list (`container/allow.json`).
- `spec.ts` refuses `container` on a Claude config: "only codex and opencode run in a container".
- `run.ts` finds the Claude transcript in `~/.claude/projects` (or `EVAL_RUNNER_PROJECTS_DIR`), by session id.
- `graders/review.mjs` runs `claude -p` on the host, with read-only tools, `--setting-sources user` and the login of the owner. `graders/review-codex.mjs` runs `codex exec` on the host, with a private `CODEX_HOME`.
- Command graders with `container: true` (mutation) run in the check image, with no network.

## Design

### 1. The image

- The Dockerfile installs `@anthropic-ai/claude-code` at a pinned version (`ARG CLAUDE_VERSION`), next to Codex and opencode. `pnpm eval:image --latest` also writes the last published Claude Code version.
- The image tag, and so the cache key, holds the Claude Code version. A run on the host keeps the version of the host CLI in its key.
- The Claude Code version of the image and of the host can differ. The result page shows the version of each run.

### 2. The login

- The owner runs `claude setup-token` once, on the host. The owner keeps the token where they want (a shell profile, a password manager) and exports `CLAUDE_CODE_OAUTH_TOKEN` before a run.
- The runner adds `CLAUDE_CODE_OAUTH_TOKEN` to `passEnv` of a Claude container config. Docker reads the value from its own environment (`-e NAME`), as for the opencode key today.
- The plan refuses a Claude container config when the variable is not set: "set CLAUDE_CODE_OAUTH_TOKEN (claude setup-token)". The dry run shows the same problem. No run starts.
- The private home holds no `.claude.json` and no `.credentials.json`. Claude Code finds the login in the variable only.

### 3. A token that leaks into the results

The agent shell sees the variable. A bad or confused agent can write it into a file of the clone or print it.

- After the run, the runner looks for the token value in the diff, the raw events and the transcript. It looks for the value only, never logs it, and never writes where it found it beyond the file name.
- If the value is there, the run is an error with the note "the run wrote the login token: the token is redacted, renew it". The runner replaces the value with `[redacted]` in each file before it writes the results. The diff with the token never reaches a grader or the check.
- The README tells the owner to renew the token after such a run (`claude setup-token` again).

### 4. The network

- `allow.json` gets a `claude` entry: `api.anthropic.com`. A probe checks which other hosts Claude Code needs with a token login (see "To probe").
- The container sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1`, so the list stays short.
- `containerAllow` of the config adds hosts, as for Codex and opencode.

### 5. The agent invocation

- The argv is the one of `buildCommand`, with two changes:
  - `--settings` and `--mcp-config` name files in the private home, not in the run directory of the host.
  - `sandbox` is refused with `container: true`. The container is the boundary, as `danger-full-access` for Codex. The Linux sandbox of Claude Code needs bubblewrap, which an unprivileged container does not give.
- `--setting-sources project,local` stays. The private home has no user settings, so the result is the same.
- Hooks and skills of the harness are in the clone (`.claude/`), so they run in the container. A hook that needs a tool of the host fails in the container: the run shows it as a hook error.
- `EVAL_COST_LOG` is not given, as for the other container agents. The cost comes from `total_cost_usd` of the result.

### 6. The transcript

- Claude Code writes the session to `/home/agent/.claude/projects/-work/<session id>.jsonl`. The runner reads it from the private home on the host, after the run and before the home is removed.
- `run.ts` keeps its search in `~/.claude/projects` for a host run.

### 7. The review graders

- A grader gets `container: true` with `kind: "agent"` semantics: the agent image, the clone mounted read-only at `/work`, the internal network and the proxy.
- `review.mjs` in a container runs with `CLAUDE_CODE_OAUTH_TOKEN` and the `claude` allow list. `review-codex.mjs` runs with a copy of the Codex `auth.json` in the private home and the `codex` allow list.
- The prompt of the grader holds the diff. Section 3 removes a leaked token from the diff before any grader runs.
- A grader on the host stays possible. The spec chooses per grader.
- Built as `agentContainer: "claude" | "codex"` on a command grader: `container: true` already names the check container. A free probe showed that the Codex sandbox cannot start in the container (bubblewrap needs a user namespace), so `review-codex.mjs` uses `danger-full-access` there, with the clone read-only.

### 8. The spec

- `container: true` is allowed on a Claude config (no `agent`, or `agent: "claude"`).
- With it: `sandbox: true` is refused, `containerEnv` and `containerAllow` work as for the other agents.
- The cache key holds `container`, the image tag and the version of Claude Code in the image.

## Order of work

1. Probe (free, then one paid run that the owner approves): the hosts that Claude Code reaches with a token login, the transcript path in the container, a hook of the harness in the container.
2. Image, spec rule, allow list, invocation, transcript, leak scan. Tests with a fake `claude` and a fake `docker`, as for Codex.
3. Review graders in the container.
4. One paid trial: 3 runs of one task, host against container, before a campaign uses it.

## To probe

- The hosts besides `api.anthropic.com` that Claude Code needs with `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- Whether a token login refreshes anything or writes a file in the home.
- Whether `--max-budget-usd` and `total_cost_usd` work the same with a subscription token.
- The speed of a run in the container, against the host, on one task.

## Risks

- The token gives the subscription of the owner to anything in the container for one year. Section 3 catches a token written to the results. It cannot catch a token sent to an allowed host. The allow list holds the Anthropic API only.
- A host run and a container run of the same config give two conditions. Compare them only with two config names.
- The image version of Claude Code can be ahead of or behind the host version. Two campaigns with two image versions are not comparable.
