# Run agent code without the secrets of the host

## Intent

The acceptance check and the mutation grader run code that an agent wrote. Today that code runs on the host, with the whole environment of the runner and with read access to the home folder. A bad diff can read a key or a login and send it out. The launcher page will make such runs one click away, so this comes before it.

The owner asked for it: "faudra conteneuriser pour éviter le leak de secret". The owner chose Docker (approach 1), after a minimal environment.

## Goals

- Code from an agent diff gets no variable of the host, except the ones a spec names.
- With `task.container`, that code sees the clone and a few read-only folders, and has no network.
- A spec with no new field keeps its cache key. The key never held the host environment, so a minimal environment does not change it.

## Non-goals

- The Claude agent and the review graders. They need a login and the network. A second design covers them.
- Services or a database for the check. A spec whose check starts containers itself stays on the host.
- Windows.

## Anti-goals

- A check that falls back to the host when Docker is missing.
- A run in a container and a run on the host under the same cache key.

## Current state

- `exec.ts` gives `{ ...process.env, ...env }` to each child process.
- `check.ts` runs `task.acceptance.command` on the host (used by `run.ts` and `recheck.ts`). `grade.ts` does the same for `grader.command`.
- `task.setup` runs on the base commit, before the agent, and before the diff in `rebuildRun`. It runs no agent code. It stays on the host, with the network and the full environment.
- `container.ts` runs Codex and opencode agents in Docker.

## What a probe showed

One real task was checked by hand, with a saved agent diff, on OrbStack (linux/arm64):

- The hidden tests pass in a container with the exact command and flags of this design: 19 of 19, as on the host. A first run with the same limits took 13 s, against 7.6 s on the host.
- The mutation grader gives the same five findings in the container as on the host. Stryker needs 226 s with 2 CPU, against about 80 s on the host, with no out-of-memory or pids error.
- The host check with a minimal environment (`env -i` and the list of part 1) gives the same 19 of 19. One task only.
- The image must have the Node and pnpm versions of the task repository. The agent image has other versions.
- `pnpm exec` checks the installed packages and starts an install. Without a network it hangs. `pnpm_config_verify_deps_before_run=false` turns this off. The setup command needs it too: a `pnpm run` in it removed the Linux binaries.
- A native module needs its Linux binary. `pnpm install --force` installed the binaries of every platform.
- A `pnpm` command of a host agent can run the same silent install, and remove the Linux binaries from its clone. So the check cannot use the clone of the agent.

## Approaches

| Approach | For | Against |
|---|---|---|
| **1. Docker (chosen)** | A real boundary. Works on Linux and macOS. Reuses `container.ts`. | Linux binaries and an image per repository. |
| 2. Seatbelt (`sandbox-exec`) | Same Node, same binaries. | macOS only, deprecated, weaker. |
| 3. Minimal environment alone | Small. | The code still reads the files of the home folder. |

## Part 1: minimal environment

`Exec` gets an option `cleanEnv: true`. The child then gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TMPDIR`, `TERM` and `CI` from the host, plus the paths of the toolchains (`NVM_DIR`, `PNPM_HOME`, `VOLTA_HOME`, `ASDF_DATA_DIR`, `MISE_DATA_DIR`, `COREPACK_HOME`, `JAVA_HOME`) and of Docker (`DOCKER_HOST`, `DOCKER_CONTEXT`), plus the `env` of the call. `NODE_OPTIONS` and registry tokens are not in the list.

It is used for the acceptance command and the command graders. Two new optional fields, `task.acceptance.passEnv` and `passEnv` on a command grader, name more host variables. A name is `[A-Za-z_][A-Za-z0-9_]*`. A named variable that is not set is skipped.

This is the default for all specs. *(My call: a safe default that a spec can open, and not the reverse.)* A check that needs another variable must name it. The README says so. A spec whose check needs a variable that is not named fails until it names it: adding `passEnv` to the acceptance changes its cache key, so its cached runs are not reused. Earlier cached results, made with the whole environment, stay valid and stay reused. *(My call: the key never recorded the environment, and a new key would throw away paid runs.)*

This protects variables only. Without `task.container` the code still reads the files of the home folder.

A grader that runs `claude` or `codex` finds its login through `HOME`. A login in a variable (`ANTHROPIC_API_KEY`, `CODEX_HOME`) must be in `passEnv`.

## Part 2: the container

```json
"task": {
	"container": { "image": "my-app-check:1", "memory": "4g", "cpus": 2, "env": { "CI": "true", "pnpm_config_verify_deps_before_run": "false" } }
}
```

- `image` is required. The runner never pulls or builds it. When Docker does not answer or the image is missing, the runner stops before the first agent, with the name of the image. A `--dry-run` with `task.container` does the same, because the cache key needs the image id. It never starts a container. `recheck` and `grade` do the same before the first clone.
- `memory` defaults to `4g` and `cpus` to 2. `env` is literal text. It cannot set `PATH`, `HOME`, an `EVAL_*` name or a `DOCKER_*` name.
- `setup` (`{ command, timeoutSec }`) replaces `task.setup` for the check. It is optional. It runs on the host, on the base commit, before the diff.
- The cache key holds `task.container` and the id of the image (`docker image inspect --format {{.Id}}`). So a rebuilt image gives new runs. The grade key holds them too, for a grader with `container: true`.
- With `task.container`, the acceptance command runs in it, in a new clone and not in the clone of the agent. See "The clone of the check".
- A command grader runs in it when it has `container: true`. That is an error when the task has no `container`. A pattern grader runs nothing.
- `passEnv` together with the container is an error. *(My call: a host variable in the container is the leak that this design closes.)*

Each container gets:

- `docker run --init --network none --user <uid>:<gid> --cap-drop ALL --security-opt no-new-privileges --read-only --pids-limit 512 --memory … --memory-swap <same> --cpus …`;
- tmpfs: `/tmp`, and `/home/agent` as `HOME`;
- mounts: the clone at `/work`, read and write. The spec folder at its own absolute path, read-only, always. For a grader: `eval-runner/graders/` at its own path, read-only, and the copy of the diff (`EVAL_DIFF`), read-only;
- the `EVAL_*` variables of today, `container.env`, and nothing else. Variables go by name (`-e NAME`), as in `containerize`, except `HOME`, which goes as `-e HOME=/home/agent`: by name it would change the home of the Docker client. The Docker client itself keeps the whole environment of the runner, because it needs `DOCKER_HOST`, `DOCKER_CONTEXT` and `HOME`. Only the `-e` names reach the container.

The mounts keep the host paths, so a command such as `node "${EVAL_RUNNER}/graders/mutation.mjs"` works unchanged. The name of the user folder shows in these paths. No file of the home folder does.

A spec folder can hold other tasks, so the container can read their text. It has no network. *(My call: a scan of the command text would miss a script that reads `EVAL_SPEC_DIR`.)* A spec folder that is the home folder, or a parent of it, is an error.

The name of the container is `containerName(evalId, runId)` with the suffix `-check` or `-grade-<grader>-<sample>`. The runner removes it by name after each call, also after a timeout or an abort. An acceptance log and a grade log keep their place and size limit.

**Docker errors are not agent errors.** Exit code 125, 126 or 127 from `docker run`, for a container that never started (`docker inspect`), is an infra failure. The command can exit with these codes itself, and that is a failure. An infra failure is `acceptance.infra: true`, or a grade with the status `error`.  Exit code 137 without a timeout gets the note "killed, probably out of memory (limit 4g)".

## The clone of the check

With `task.container`, `run.ts` takes the diff, removes the clone of the agent as today, and calls `rebuildRun` for the check: a new clone at the base, the setup of the check on the host, the saved diff, then the hidden tests. `recheck` and `grade` already work this way. So the agent cannot leave a changed `node_modules` for the check.

- A command grader with `container: true` gets a clone made the same way, with `container.setup`. A grader without it keeps `task.setup`.
- It costs one more setup per run (about 40 s in the probe) and no model call.
- The saved patch holds no binary content. So the run writes a temporary patch with `--binary` for its check. A run with a binary file is judged as any other (decided on 2026-11-30: an infra result would hide a failure). When the rebuilt diff still does not have the counts of the run, the acceptance is `infra: true` with a note. The run stays.
- Files that the agent made and git ignores do not reach the check. A check that needs generated files must make them itself.
- A setup that fails is `infra: true`.
- A package that the diff adds is not installed. The host check does not install it either, unless the package manager does. The check fails. The record then has the note "the diff changes <file>, and the check has no network", for `package.json` and the known lockfiles. The result stays a failure, not `infra`. *(My call: the note shows it, and the routing table stays simple.)*

**Hard links.** A package manager can hard link a file of its store into the clone. Code in the container could then write to the store, and the host would run the changed file later. Before each container, the runner runs `find <clone> -type f -links +1 -print -quit`. A result is an error that names the file: the setup must copy or clone (for pnpm, `--package-import-method=clone-or-copy`).

## What it does not protect

- The setup commands, which run on the host and with the network, on the base commit.

- The agent itself runs on the host when it is Claude.
- Code in the container can change the clone and the output: it can forge a passed check or a grade. It could before.
- A kernel or Docker escape.
- The files that the code leaves in the clone. The runner does not read the clone after the check. Removing it does not follow links.

## Tests

- `cleanEnv`: a canary variable of the host is absent from an acceptance command and from a grader, and present when `passEnv` names it.
- The argv of the container: each flag and each mount, for an acceptance and for a grader. No host variable value in it.
- No fallback: a missing image stops run, recheck, grade and campaign with exit code 2, and no agent starts.
- Cache: no new field, the same key as today. Another image id, another key.
- A timeout and an abort remove the container.
- The check uses a new clone: a file that the agent left in an ignored folder is not there. A binary diff is `infra`. A hard link stops the container.
- The Docker client gets the host environment, and no `container.env` name can change it.
- Codes 125, 126, 127 and 137.
- One optional test with a real Docker, skipped without it: the code cannot read a canary file of the home folder, cannot open a socket to the host, and cannot write outside `/work`, `/tmp` and its home.

## Moving the private suites (local, not in this repository)

One Dockerfile per repository with its Node and pnpm. Change the setup commands to install the Linux binaries. Then check each task with its saved diffs, on the host and in the container. Both must give the same tests passed. A task whose check needs a service stays on the host. This costs no model call.

## Left to the builder

- Where the shared argv builder lives in `container.ts`, so the agent path and the check path share the safety flags.
- The wording of the errors.
- The README text.
