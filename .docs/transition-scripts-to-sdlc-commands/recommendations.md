# Recommendations: where each script belongs

This document is the recommendation table of WI-0291. It follows the rule in `README.md` and covers exactly the scripts of
`inventory.md`: one row for each, keyed by the repository path in the first column. The table recommends; it changes no
script and files no work-item draft. Where a rationale names another script it uses the bare file name.

Destinations are exactly `sdlc`, `sdlc-dev` or `no change`. The command name is given for `sdlc` and `sdlc-dev` rows, and is
`-` for `no change` rows. The names for new commands are proposals: seven rows go under one new group, `sdlc orchestrator`,
one is the top-level `sdlc launch`, and two are existing commands, marked "(exists)" or named as existing in the row. The
group name is an open decision (see `README.md`).

## The table

| Path | Destination | Proposed command | Rationale |
| --- | --- | --- | --- |
| `bin/cli.js` | no change | - | It is the `sdlc` command itself (the `bin` entry of `package.json`, run by the shim): a launcher with no logic that imports the compiled CLI. A command cannot be a launcher of itself, so there is nothing to move. |
| `bin/schema-validate.js` | no change | - | The launcher of the vendored validator: the package's own validator, which the validation code of `work-item validate`, `task validate` and the pre-commit hook loads in process when it can and otherwise spawns through this file. It holds no sdlc logic and is not a bespoke automation script, and the validator it fronts is already compiled code of the package, so a command wrapper would only start it again. |
| `scripts/bootstrap-template.mjs` | no change | - | The template that `sdlc bootstrap` already copies into a repository, where it runs in a teammate's fresh clone before any sdlc exists on the machine; it must run with plain `node` and cannot call an sdlc command. The command that places it exists; the file is its payload. |
| `scripts/build-bundle.mjs` | no change | - | Builds the bundle from the tracked files of a checkout, so it looks development-only, but a teammate's committed bootstrap script runs the pinned checkout's copy by path in a fresh clone (and `install.mjs` runs it too) before any CLI has been built or installed. It does its own `yarn install` and compile in a temporary directory, so it must stay a plain `node` file at this path. |
| `scripts/git_hooks.mjs` | sdlc | `sdlc hook pre-commit`, `pre-push`, `post-merge`, `post-checkout` (exist) | The hooks validate work items, enforce the test-case trace rules and the release rules: work-item management and software automation in every bound repository. The four `sdlc hook` commands already exist but spawn this file; the transition moves the handler code into the package so that they run it in process, leaving the other 24 hook names as no-ops. |
| `scripts/init.mjs` | no change | - | It prints the shell code that puts `<home>/bin` on a terminal's `PATH`, so it runs before `sdlc` can be found; an `sdlc` command cannot put `sdlc` on the path it is looked up from. It needs only `node` and is installed into `<home>/bin` for that reason. |
| `scripts/install.mjs` | no change | - | It runs to install sdlc onto a local machine's repository (it builds and installs a bundle, installs the shim and the hooks, registers and binds the repository), so it cannot be an `sdlc` command: it must run before any `sdlc` exists, with plain `node` from a checkout, whose default run builds the bundle itself in a temporary directory and needs no built `dist/` in the checkout, or from an installed bundle, whose copy a committed bootstrap script runs with `--from-bundle`. It is not an `sdlc-dev` command either: an `sdlc-dev` CLI would be compiled code of the same checkout, which the installer's first run does not require to be built. WI-0354 adds `sdlc install` for setting up a repository once `sdlc` is on the machine; this script stays for the first install, where that command cannot run yet. |
| `scripts/launch.mjs` | sdlc | `sdlc launch` | It starts the orchestrator for any repository: checks the installation, resolves the configuration, takes the entry lock and runs `claude --agent sdlc-claude-entry`. That is software automation of work-item processing, not sdlc development. From an installed bundle it already needs nothing of a checkout, so the shim can run it as a command; only the legacy checkout mode (which needs the `~/.claude/agents` link) has no counterpart. |
| `scripts/repository-entry.mjs` | no change | - | The legacy entry script of the pre-bundle binding: copies of it are committed into bound repositories and locate an sdlc checkout through the `~/.claude/agents` link. It exists for repositories that are not on the bundle layout and goes away with that layout (`sdlc bind` already removes the copies), so no command should replace it. |
| `scripts/sdlc-shim.mjs` | no change | - | It is what runs when a user types `sdlc`: it chooses and verifies a bundle and runs that bundle's CLI, so it cannot be a command of the CLI it launches. It holds no sdlc logic by design and answers `sdlc version` itself. |
| `.claude/hooks/sdlc-agent-guard.mjs` | sdlc | `sdlc orchestrator guard <role> --agent <name>` | The guard is the PreToolUse policy of the agents that process work items in any repository, so it is automation. It is loaded from every agent definition by a script path derived from the `~/.claude/agents` link, which a command removes. It runs before every tool call and the shim verifies the whole bundle on each start, so the cost per call must be measured before the move (see "Constraints"). |
| `.claude/scripts/sdlc-configuration.mjs` | no change | - | A library with no command-line entry: the one configuration resolution that the CLI (`src/core/configuration.ts`), the guard, the state library and `launch.mjs` load. There is no command to propose, and while scripts call it the file stays as it is; if a later step ports those callers, the code they need from it becomes package code behind the commands, which is an implementation detail and not a command (see "Sequencing"). |
| `.claude/scripts/sdlc-dispatch-preview.mjs` | sdlc | `sdlc work-item dispatch agents` (exists) | Its classification already is this command (it is an adapter that loads the compiled code), and its remaining Git-reading checks (`planningOverlap`, `scopeRequestCheck`, `amendmentRequestCheck`) back the `overlap`, `scope-request` and `scope-check`, and `amend-request` subcommands of the state script (the preview's own header calls the first `planning-overlap`, a name the state script does not have). Work-item classification is work-item management; the transition removes the adapter once its four importers call the command or package code. |
| `.claude/scripts/sdlc-dispatch-watch.mjs` | sdlc | `sdlc orchestrator watch` | A poller of the classification that wakes the dispatcher when the actionable signature changes: automation of the orchestrator in any repository. It is started by the dispatcher by script path, which a command replaces. |
| `.claude/scripts/sdlc-merge-train.mjs` | sdlc | `sdlc orchestrator merge-train` | It lands accepted plans and merges `integrate` work items under the integrator lock: work-item management in any repository, run as a Monitor by the dispatcher. It already calls the CLI for `work-item validate` and `update-dependents`. |
| `.claude/scripts/sdlc-orchestrator-lib.mjs` | no change | - | A library with no command-line entry: the runtime-state, lock, claim, event-log and request-draft helpers that six scripts import and that the compiled CLI loads with `createRequire`. There is no command to propose, and while scripts call it the file stays as it is; if a later step ports those callers, the code they need from it becomes package code behind the commands, which is an implementation detail and not a command (see "Sequencing"). |
| `.claude/scripts/sdlc-orchestrator-state.mjs` | sdlc | `sdlc orchestrator <subcommand>`, one for each subcommand (names in "The state script's subcommands") | Every agent and the dispatcher use it to claim work items, take locks, flag, run gates and record scope and amendment requests: orchestration of work-item processing in any repository, which is the definition of `sdlc`. It is the script the agent definitions name most, as `STATE`, and the agent guard's rules are keyed to its file name, so both change together with it. |
| `.claude/scripts/sdlc-request-filer.mjs` | sdlc | `sdlc orchestrator file-requests` | It is the only process that commits approved work-item requests and already runs `work-item new` through the CLI: work-item management in any repository, run as a Monitor by the dispatcher. |
| `.claude/scripts/sdlc-run-usage.mjs` | sdlc | `sdlc orchestrator usage` | It sums agent runs per agent, stage and work item from transcripts, for any repository the dispatcher serves. It is a library with no entry; its one caller is the state script's `usage` subcommand, which becomes this command, so the file's code moves with it. |
| `.claude/scripts/sdlc-status.mjs` | sdlc | `sdlc orchestrator agents` | It shows the running agents and what waits for the user from the claims and the classification: monitoring of work-item processing in any repository. The name avoids `sdlc orchestrator status`, which is the state script's own `status` subcommand. |

## The rule behind the destinations

The destinations follow the rule of the request, stated in `README.md`: `sdlc` is for commands used in software automation
and work-item management, in any repository bound to sdlc; `sdlc-dev` is for commands only for the development of the sdlc
repository. A row is `no change` when no command can or should replace the file: it must run before or without the CLI
(the installer, the bootstrap template, the shim, the path initialiser, the bundle builder), it is the CLI or its internal
launcher, it is a library with no command-line entry, or it belongs to a layout that is being retired.

No row is `sdlc-dev`. Each file that is only needed to develop sdlc was checked and kept as it is for a reason of its own:

- `build-bundle.mjs` and `install.mjs` are run by consumers' committed bootstrap scripts, and by a user with a checkout
  that has not been built or with an installed bundle, where no CLI of either kind exists yet.
- The `schema-validate.js` launcher is the vendored package's own launcher, which the CLI's validation uses as its
  fallback in every repository; wrapping it would duplicate that vendored CLI's own commands.
- The developer gate `schema-validate`, which `SKILL.md` and `README.md` run by name from `PATH`, is not run through a file
  of this repository that anything installs under that name.

A thin `sdlc-dev` wrapper in front of the first two, for use inside the sdlc checkout only, would be additive and is not
recommended here as a replacement; it is an open decision in `README.md`.

## The state script's subcommands

The state script is one row above because it is one file. Its subcommands are listed here, not as table rows, so the
`sdlc orchestrator <subcommand>` names are settled once. All keep the options and exit codes of the script.

| Group | Subcommands (the `sdlc orchestrator` name equals the subcommand name) |
| --- | --- |
| Configuration and gates | `config`, `gates`, `gate-run` |
| Session and claims | `status`, `claim`, `release`, `release-ended`, `event` |
| Locks | `lock`, `unlock` |
| Per-item facts | `planning`, `overlap`, `handoff`, `flag`, `hold`, `wait-planning`, `clear`, `rereview`, `validate` |
| Scope and amendment requests | `scope-request`, `scope-check`, `scope-resolve`, `amend-request`, `amend-resolve`, `merge-as-is` |
| Pauses | `pause`, `resume` |
| Primary-branch gate records | `primary-gates`, `primary-gates-rerun`, `primary-gates-verify`, `primary-gates-verify-run`, `primary-gates-check`, `primary-gates-admit`, `primary-gates-show` |
| Reports | `usage` (shared with the row of `sdlc-run-usage.mjs`), `filing-target` |
| Steward and stability improver | `steward-baseline`, `steward-reviewed`, `stability-baseline`, `stability-reviewed` |
| Request drafts | `request approve`, `request reject` |

`primary-gates-verify-run` is the detached process that `primary-gates-verify` starts; it is an internal subcommand, which a
port may keep hidden. `validate` here validates one work item through the CLI and is not `sdlc work-item validate`.

## Sequencing

The order below follows what each script imports or runs, so that no step leaves a script calling something that moved.
It is a dependency order of the recommendations, not a plan of work items.

1. **The two libraries first.** `sdlc-configuration.mjs` and `sdlc-orchestrator-lib.mjs` have no row that moves them, but
   they are imported by the scripts of every later step, and the compiled CLI already loads both from `.claude/scripts/`
   at run time (an inverted dependency: package code reaches into a script directory). The commands of the later steps
   need the code they hold available as package code, so making it available comes first; it also lets
   `sdlc config show` stop depending on a script.
2. **The self-contained read-only commands**: `usage` and the status table (`sdlc-status.mjs`), then `watch`.
3. **The state script's subcommands**, group by group, each with the agent-definition text that names `STATE` and the guard
   rule that recognises the script's file name, which must accept both forms while both exist.
4. **The request filer and the merge train**, which use the state and lock helpers and are started by the dispatcher.
5. **The guard**, after the per-call cost through the shim is measured.
6. **The hook handlers** (`git_hooks.mjs`): `install.mjs` and `launch.mjs` import hook-name constants from it, and the
   sdlc repository's own installed hooks call it by path, so those uses are rewritten first.
7. **`launch.mjs`**, last of the orchestrator scripts, because it runs the state script (`steward-baseline` and
   `stability-baseline`) and imports the library.
8. **The adapter `sdlc-dispatch-preview.mjs`**, once the watch, status, merge-train and state scripts no longer import it;
   the tests that prove the dispatcher's rules through it (`tests/claude-entry-dispatch.test.ts`) are re-pinned at that
   point under the rules of `SKILL.md` section 6.

## Constraints that every step shares

- **Two ways to run an agent today.** Agent definitions call scripts by a path derived from the `~/.claude/agents` link
  (checkout mode) or from a path the bundle build bakes in (bundle mode). A command is found through `PATH`, which a
  session started from an installed bundle sets; a launch from a checkout does not, so checkout mode keeps calling
  `node <sdlc>/bin/cli.js` as the entry agent's `SDLC` stand-in does. A command replaces a script only where the agent
  definition and the guard accept the command form.
- **The guard is keyed to names.** The guard recognises the state script by its file name and the commands `work-item new`,
  `work-item start`, `request approve`, `pause` and `merge-as-is` by their text; a renamed command must be matched by the
  same rule in the same change.
- **The shim verifies the bundle on every start**, reading every listed file, which is acceptable for a command a person
  runs and is a risk for one that runs before every tool call (the guard). The Monitors the dispatcher starts are long-running
  processes started once. The cost has not been measured in this review.
- **Scripts that tests run directly.** Tests that spawn the scripts (for example the dispatch, state, filer and merge-train
  tests) are re-pinned or moved with them; this review inventoried the scripts, not the tests.
- **The bundle build** copies `bin`, `scripts`, `schemas`, `.claude/agents`, `.claude/hooks`, `.claude/scripts` and
  compiles `dist`, and rewrites the placeholder and the derivation of the sdlc root in the text files of `.claude/agents`, `.claude/hooks`,
  `.claude/scripts` and `scripts` (the derivation only in `.claude/agents`); code that moves into the package is compiled into `dist` and needs
  no copy, and code that stays must stay in a directory the build copies.
