# Local Code Quality Guardrails

Self-contained local ratchet and pre-push hook located entirely under `config/scripts/cq/`.

## Commands

| Command                                                                                          | Purpose                                                       |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `sh config/scripts/cq/install-hooks.sh`                                                          | Install pinned local tools and pre-push hook                  |
| `sh config/scripts/cq/install-hooks.sh --check`                                                  | Verify effective hooks and pinned tools are active            |
| `sh config/scripts/cq/install-hooks.sh --uninstall`                                              | Remove guardrail-owned hooks, exclude entry, and local config |
| `node config/scripts/cq/ratchet.mjs`                                                             | Run the ratchet manually on the working tree                  |
| `node config/scripts/cq/ratchet.mjs --write-baseline`                                            | Create initial baseline or lower an existing baseline         |
| `node config/scripts/cq/ratchet.mjs --accept-upstream`                                           | Update baseline only for verified upstream sync increases     |
| `node_modules/.bin/vitest run --config config/vitest.config.ts config/scripts/cq --maxWorkers=2` | Run the guardrail test suite                                  |

## Isolated Tools

Pinned tools (`jscpd@5.4.3`, `c8@12.0.0`, `typescript@6.0.3`) are declared in `config/scripts/cq/tools/` and installed by `install-hooks.sh` into `<git-common-dir>/cq-tools` outside tracked files. The push hook never downloads tools and never falls back to global binaries.

## Hook Installation and Husky Coexistence

- When Husky is active (`core.hooksPath=.husky/_`), `install-hooks.sh` leaves Husky active, creates an untracked guardrail-owned `.husky/pre-push` shim, and registers it in the local Git exclude file (`git rev-parse --git-path info/exclude`).
- When no custom `core.hooksPath` is set, `install-hooks.sh` sets local `core.hooksPath=config/scripts/cq/hooks`, forwards other client-side hooks to `<git-common-dir>/hooks/`, and also prepares the untracked `.husky/pre-push` shim if `.husky/` exists so a later `pnpm install` preserves the gate.
- If an unknown custom `core.hooksPath` or an unowned `.husky/pre-push` exists, the installer exits nonzero without altering files or config. To integrate manually, invoke `sh "$(git rev-parse --show-toplevel)/config/scripts/cq/hooks/pre-push" "$@"` from your existing `pre-push` hook, forwarding stdin and exit status.
- Do not bypass hooks with `HUSKY=0` or `git push --no-verify`. When Husky is active, `--check` reports `HUSKY=0` as ineffective protection.
- Git resolves a relative `core.hooksPath` against each worktree root. A linked worktree that shares `.husky/_` but has no local `.husky/_/pre-push` would run no pre-push hook, so the installer also creates a guardrail-owned `.husky/_/pre-push` forwarder there (Husky replaces it with its own equivalent on its next install), and `--check` fails while that runner is missing.
- With Husky active, the installer and `--check` require `.husky/_/pre-push` to be executable (where file modes apply) and to reach the guardrail hook: they run it once with empty input, as Git would, and require both the hook's empty-input refusal and a nonzero exit status. A custom runner that does not forward, or that swallows the hook's exit status, fails with the manual integration command.

## Configuration

- **Fork base ref**: defaults to `refs/remotes/origin/main`. Override per clone with:
  ```sh
  git config --local cq.forkBaseRef refs/remotes/<fork-remote>/main
  ```
- **Upstream protection**: pushes targeting `github.com/stablyai/orca` are refused automatically.

## Test Runner Routing

`test-runner-routing.mjs` is the single definition of how selected tests run per area, shared by the pre-push guardrail tests and CRAP coverage collection:

| Area                 | Preparation                                                          | Runner                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/`, root      | build workspace packages when stale (`build-workspace-packages.mjs`) | coverage: Node Vitest with `run --config config/vitest.config.ts`; pass/fail: the repository wrapper `run-vitest.mjs` with the same arguments |
| `config/scripts/cq/` | none                                                                 | the documented guardrail command above                                                                                                        |
| `mobile/`            | none                                                                 | mobile's own Vitest and configuration                                                                                                         |
| `cloud/`             | the nearest package's `pretest` script once per state                | that package's `test` script with explicit file selectors and `--maxWorkers=2`                                                                |
| other                | none                                                                 | `node --test`                                                                                                                                 |

Every run uses at most 2 workers and explicit test files. pnpm is invoked exactly as the repository's `config/scripts/tool-invocation/pnpm-cli-invocation.mjs` resolves it (command, `prefixArgs`, shell); the guardrails load that file only when a pnpm step is needed and fail with a clear message when it is missing. Coverage runs under Node because Bun workers write no V8 coverage; preparation steps run without coverage instrumentation, so only the test run can write into the coverage directory, and a test run that produced no coverage data fails the check. Missing mobile or cloud dependencies fail with the matching `pnpm --dir <area> install` command.

## Subprocess Timeouts

Every spawned process is killed and the check fails with a timeout error once it exceeds its limit (`SUBPROCESS_TIMEOUTS_MS` in `settings.mjs`): git 2 minutes, the duplicate scan 20, test runs 15, a chained pre-push hook 10, and the isolated tool install 10.

## Upstream Synchronization

When syncing commits from a local remote whose URL is `https://github.com/stablyai/orca.git`:

1. Fetch upstream: `git fetch upstream main`
2. Merge or rebase onto `upstream/main`.
3. Update the baseline for verified upstream-only increases:
   ```sh
   node config/scripts/cq/ratchet.mjs --accept-upstream
   ```
4. Commit `config/scripts/cq/baseline.json` and push to your fork. Fork-authored edits and conflict resolutions remain subject to full ratchet and CRAP checks.
