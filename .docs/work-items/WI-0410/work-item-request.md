---
title: "Run the four sdlc hook commands in process from package code instead of spawning scripts/git_hooks.mjs"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0409
  - WI-0342
  - WI-0346
  - WI-0369
---

## Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`scripts/git_hooks.mjs`, destination `sdlc`, proposed command `sdlc hook pre-commit`, `pre-push`, `post-merge`, `post-checkout`, all
four marked "(exists)". Its rationale: the hooks validate work items, enforce the test-case trace rules and the release rules, which is
work-item management and software automation in every bound repository; the four `sdlc hook` commands already exist but spawn this
file, so the transition moves the handler code into the package so that they run it in process, leaving the other 24 hook names as
no-ops. `inventory.md` describes the script: it exports `ALL_GIT_HOOKS` (28 hook names), `DISPATCHING_GIT_HOOKS`, `SHIM_GIT_HOOKS` and
`HOOK_NOTICES`, and a handler for each hook name; four handlers do work (`pre-commit`, `pre-push`, `post-merge`, `post-checkout`) and
the other 24 return 0; its entry is `node git_hooks.mjs dispatch <hook-name> [args]`; it imports `node:` modules only and duplicates a
small request-title rule of `src/core/work-item-request.ts` on purpose (`README.md` finding 6). The sequencing of the table says that
`install.mjs` and `launch.mjs` import hook-name constants from it and the sdlc repository's own installed hooks call it by path, so
those uses are rewritten first.

## Required behavior

Script and commands: `scripts/git_hooks.mjs` is replaced by the four existing commands `sdlc hook pre-commit`, `sdlc hook pre-push`,
`sdlc hook post-merge` and `sdlc hook post-checkout`, which run the handler of that hook as package code under `src/core/` in
process, with the arguments Git passes and, for pre-push, the ref lines on standard input, and exit with its status.

What the commands do that the script does today (all of it, unchanged): `pre-commit` blocks staged deletions of `work-item.json`,
classifies request-only work items, validates the staged work items with the schemas of the index in the sdlc repository and the
installed CLI's schemas elsewhere, enforces the planning-branch path rule, the test-case trace rules (`sdlc hook precommit
testCase`) and the repository-guidelines check, and refuses a commit that adds the `work-item.json` of a rejected request;
`pre-push` applies the release-tag and version rules (and the `sdlc.releasePolicy` opt-out and the missing `package.json` notice);
`post-merge` prints the reminder and the binding-change notice; `post-checkout` prints the binding-change notice and never fails. The
output contract of `SKILL.md` section 7 ("Hook output": findings first with `Remediation:`, the closing lines, only the notices of
`HOOK_NOTICES`) holds, and `HOOK_NOTICES` stays one list in code and in `SKILL.md`. The duplicated request-title rule goes: the
package's `work-item-request` code is the one rule. `src/core/git-hook-run.ts` stops spawning `node scripts/git_hooks.mjs dispatch`.

Places that run the script and must run the command instead, and what stays at a path that a `no change` file imports:

- `scripts/install.mjs` imports `ALL_GIT_HOOKS`, `DISPATCHING_GIT_HOOKS` and `SHIM_GIT_HOOKS` from `./git_hooks.mjs`, resolves the
  dispatcher path `DISPATCHER = scripts/git_hooks.mjs` for the wrappers it writes in the sdlc repository, and runs in a fresh
  clone before any CLI exists, from a checkout whose default run needs no built `dist/`. `scripts/launch.mjs` imports
  `DISPATCHING_GIT_HOOKS` and checks in its preflight that an installed block calls this checkout's `scripts/git_hooks.mjs`.
  Both are `no change` or later-draft files, so the work item keeps the hook-name constants in a plain file next to the installer
  (or inlines them in `install.mjs`, as it inlines the repository identity computation), and says which; the handlers move, the
  constants stay available without the CLI. The work item decides and records whether `scripts/git_hooks.mjs` remains as that
  constants module only or goes away.
- The sdlc repository's own installed hooks: the wrappers `install.mjs` writes in the sdlc repository run `node
  <checkout>/scripts/git_hooks.mjs dispatch <name>` for the 28 hook names (`SKILL.md` section 7, `.cline/README.md`). They must run
  `node <checkout>/bin/cli.js hook <name>` (or the development-mode `sdlc` of WI-0295) for the four hooks that work and stay no-op
  blocks for the others. Decide and record how a hook behaves when `dist/` is not built (a commit in a fresh checkout, or the
  commit that changes the hook code itself): the pre-commit hook must not pass silently, and must give one line that names the
  build command.
- Repositories other than the sdlc repository already call the shim with `hook <name>`; their blocks do not change.
- Documents: `SKILL.md` section 7 (the hook list, the installed model, the `core.hooksPath` text), `README.md` and `.cline/README.md`
  where they name `scripts/git_hooks.mjs`. The golden help files `tests/fixtures/cli-help/hook-pre-commit.txt`, `hook-pre-push.txt`,
  `hook-post-merge.txt` and `hook-post-checkout.txt` are updated if the help text names the script.
- Tests that run the script or the hooks and are re-pinned under `SKILL.md` section 6: `tests/git-hooks.test.ts`,
  `tests/git-hooks/WI-0267.test.ts`, `tests/git-hooks/WI-0285.test.ts`, `tests/foreign-repository-hooks.test.ts`,
  `tests/hook-precommit-test-case.test.ts`, `tests/precommit-trace-enforcement.test.ts`, `tests/planning-branch-commits.test.ts`,
  `tests/test-case-correlation.test.ts`, `tests/launch-preflight.test.ts`, `tests/install-agents.test.ts`,
  `tests/install-binding.test.ts`, `tests/install-gitignore.test.ts`, `tests/install-skill.test.ts`, `tests/install/WI-0287.test.ts`,
  `tests/bundle-lifecycle/WI-0289.test.ts`, `tests/build-bundle.test.ts` and the support files `tests/support/configuration-layers.ts`,
  `launch-bundle.ts` and `legacy-migration.ts`. They run against temporary repositories, as now.
- The bundle build copies `scripts/` (so the file travels in the bundle today); once the handlers are compiled into `dist` no copy
  is needed for the hooks, but the constants module stays wherever the installer finds it.

Other drafts and work items it must follow:

- Follows none of the drafts of WI-0292; it has no code dependency on the orchestrator drafts. It must be followed by "Add sdlc
  launch in place of scripts/launch.mjs", because `launch.mjs` imports `DISPATCHING_GIT_HOOKS` and the preflight text it checks.
- In-flight work items that change the hooks or the same files and land first or second: WI-0118 (reduce Git hook noise), WI-0184
  (reconcile the pre-push skip lines with silent successful hooks), WI-0218 (check each pushed release in pre-push by the release
  version rule), WI-0216 and WI-0217 (release check and create), WI-0172 (release to the GitHub origin), WI-0159 (release strategy) and
  WI-0295 (development mode of the sdlc repository). The port carries `git_hooks.mjs` as it is when this work item starts, and
  moves their changes with it if they land first.

## Scope limits

- Only `scripts/git_hooks.mjs` is transitioned. Hook behavior, findings, remediation texts, notices and exit statuses do not change,
  and no hook is added or removed from the 28 names.
- `install.mjs`, `bootstrap-template.mjs`, `init.mjs` and the shim stay `no change` files; only their import of the hook-name
  constants and the dispatcher path may change, as above.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

## Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-hook-handlers-in-process`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

### Shared with other migrations

none. It touches `scripts/launch.mjs` and `scripts/install.mjs` only for the constants import (line 83-85).

### No longer true, or changed, on master

- The need is still real: `src/core/git-hook-run.ts:52` `const result = spawnSync(process.execPath, [script, 'dispatch',
    name, ...args], {` with `script` resolved at `:19` to `scripts/git_hooks.mjs`; the four commands call `runGitHook`
    (`src/cli/commands/hook/pre-commit.command.ts:33`, `pre-push.command.ts:32`, `post-merge.command.ts:32`,
    `post-checkout.command.ts:32`).
  - Line 49-51: "the wrappers `install.mjs` writes in the sdlc repository run `node <checkout>/scripts/git_hooks.mjs dispatch
    <name>` for the 28 hook names". Master `scripts/install.mjs:415`-`417`: "In the sdlc repository itself pre-commit,
    post-merge and pre-push call node <sdlc>/scripts/git_hooks.mjs dispatch and the other hooks get a block that does
    nothing; that needs <sdlc>/dist (run \`yarn build\`) and a runnable <sdlc>/bin/cli.js." (three hooks, not 28;
    `DISPATCHING_GIT_HOOKS` at `scripts/git_hooks.mjs:44` is `['pre-commit', 'post-merge', 'pre-push']`).
  - Line 74-76 statuses on master: WI-0118 abandoned, WI-0184 withdrawn, WI-0218 planned, WI-0216 complete, WI-0217 active,
    WI-0172 complete, WI-0159 complete, WI-0295 complete.
  - Still true: `ALL_GIT_HOOKS` has 28 names (evaluated), exports at `scripts/git_hooks.mjs:9`, `:44`, `:51`, `:97`; it imports
    only `node:` modules (`:3`-`7`); `scripts/install.mjs:10` imports the three constants and `:58` sets `DISPATCHER`;
    `scripts/launch.mjs:76` imports `DISPATCHING_GIT_HOOKS` and `:425` checks `scripts/git_hooks.mjs`. The reduced
    request-title rule is at `scripts/git_hooks.mjs:57`.
  - `scripts/git_hooks.mjs` had 3 commits since 2026-12-05 (latest WI-0387, 2026-12-28).

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
