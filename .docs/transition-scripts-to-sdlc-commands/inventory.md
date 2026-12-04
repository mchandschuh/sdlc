# Script inventory

This document is the inventory of WI-0291: one entry for each script file of the repository. An entry is keyed by its
repository path, written in backticks in the `###` heading of the entry, and each path appears as a heading exactly once.
The keys of this document are the inventory; prose that mentions another script uses its bare file name, never its path.

## Scope and method

- **Scope.** Every tracked `.mjs`, `.cjs`, `.js` and `.sh` file outside `src/` and `tests/`, from `git ls-files` on the
  context branch: 20 files (2 under `bin/`, 8 under `scripts/`, 1 under `.claude/hooks/`, 9 under `.claude/scripts/`; no
  `.cjs` or `.sh` file exists). `src/` and `tests/` are the TypeScript sources and tests, not scripts. The copies of
  `repository-entry.mjs` that the installer commits into bound repositories as `.sdlc/scripts/<name>` are not files of this
  repository and are described in the entry of `repository-entry.mjs`, not listed as paths.
- **State reflected.** The branch was cut from master at commit `a8d2a870`, and the inventory describes the scripts as they
  are there (package version 0.16.0). The recommendation table is in `recommendations.md`; the rule it follows is in
  `README.md`.
- **Method.** Each script was read (its header comment and its code paths), and each place that runs it was found by
  searching the repository outside `tests/` and `.docs/`: the agent definitions in `.claude/agents/`, `SKILL.md`,
  `README.md`, `.cline/README.md`, `package.json`, the other scripts, and the TypeScript sources in `src/` that load,
  spawn or copy a script.
- **Shared vocabulary.** *The shim* is the installed `sdlc` on `PATH` (`<home>/bin/sdlc.mjs`, a copy of `sdlc-shim.mjs`),
  which runs the `cli.js` of the bundle a repository is bound to. *The dispatcher* is the `sdlc-claude-entry` agent that
  `launch.mjs` starts. *The state script* is `sdlc-orchestrator-state.mjs`; agent definitions call it as `STATE`.
  `<home>` is `SDLC_HOME` when set and not empty, otherwise `~/.sdlc`.

## bin/

### `bin/cli.js`

- **What it does.** The launcher of the sdlc CLI: an 11-line file that imports `main` from the compiled CLI in `dist/` (built
  from `src/cli/main.ts`), runs it with the command-line arguments, and sets the exit code; an uncaught error is one line on
  standard error and exit code 1. It holds no logic of its own.
- **How it is run / what runs it.** `package.json` names it as the `sdlc` bin; `yarn start` and the documented
  the documented invocations of the built CLI run it from a checkout. In an installed bundle the shim runs the bundle's copy. Other scripts
  run it by path: `sdlc-request-filer.mjs` runs `work-item new` through it, and `install.mjs` runs the CLI of the freshly built bundle
  for `bundle install` (and for `bind` with `--bind`), and probes the checkout's copy with `--version` for `--hooks` and in the
  sdlc repository itself. Agents and gates run its `work-item validate` command.

### `bin/schema-validate.js`

- **What it does.** The launcher of the JSON-Schema validator vendored in `src/vendor/schema-validate/`: it imports
  `main` from the compiled copy of the vendored CLI in `dist/` and runs it, with the same error handling as `cli.js`.
- **How it is run / what runs it.** `src/core/work-item-validation.ts` names it as the package's own validator (found relative
  to the package root, with `SDLC_SCHEMA_VALIDATE` as the only override and no `PATH` search). When it can, that code
  validates in process with the vendored classes; otherwise it spawns this launcher with `node` for work-item, task and
  schema-document validation (`work-item validate`, `task validate` and the pre-commit hook go through that code). It has no
  `bin` entry in `package.json`, and a developer can run it directly with `node`. The schema gate of `SKILL.md` section 8
  and `README.md` ("Schema validation") runs `schema-validate` by name from `PATH`, which `README.md` calls the locally
  installed validator; nothing in this repository installs it, and this launcher is not run by name.

## scripts/

### `scripts/bootstrap-template.mjs`

- **What it does.** The setup script that a bound repository commits for its teammates. It reads `.sdlc/binding.json`,
  checks that Node.js satisfies the binding, and makes sure the bundle the binding pins is installed in `<home>`: it does
  nothing to the bundle when `<home>/<id>` is already installed with the pinned hash. Otherwise, after a one-time trust
  decision for the network source, it obtains sdlc from `--sdlc <path>` (a checkout at the pinned commit), from the first
  archive of the binding (sha256 compared with the pin), or from a `git clone` of the source URL at the pinned commit
  (built with the checkout's own `build-bundle.mjs` into a temporary directory), compares the content hash with the pin,
  and installs atomically. It then runs `install.mjs --from-bundle` of the installed bundle in the clone. It imports only
  `node:` modules, holds no sdlc code, commits nothing, and uses the exit codes 2, 10 to 16 and 1 that `SKILL.md` section 7
  lists.
- **How it is run / what runs it.** It is not run in place. `sdlc bootstrap` (`src/cli/commands/bootstrap.command.ts`)
  writes a byte copy of it, executable, to `install.mjs` of the repository it runs in (or to `--path`); a teammate
  then runs `node install.mjs` in a fresh clone, before any sdlc is installed on the machine.

### `scripts/build-bundle.mjs`

- **What it does.** Builds the relocatable, content-addressed bundle of everything sdlc needs at runtime from the tracked
  files of the HEAD commit of the checkout it belongs to, without writing into the checkout: `bin`, a production compile
  into `dist`, `scripts`, `schemas`, `SKILL.md`, `config/defaults.json`, `.claude/agents`, `.claude/hooks`,
  `.claude/scripts`, a production `node_modules` from `yarn install --frozen-lockfile --production`, and the manifest
  `bundle.json`, written last. It computes the id `<semVer>-<hash12>` and replaces the home placeholder and the derivation
  of the sdlc root in the copied agent definitions, hooks and scripts. Options: `--out`, and `--final-path` or
  `--final-home`.
- **How it is run / what runs it.** `install.mjs` runs it from the checkout it belongs to (default run, with `--out` and
  `--final-home`). `bootstrap-template.mjs` runs the `build-bundle.mjs` of the pinned checkout (with `--out` and
  `--final-path`) in a teammate's fresh clone, before any bundle is installed. `README.md` ("Bundle build") documents it for
  developers, and `src/core/bundle-install.ts` documents the manifest it writes.

### `scripts/git_hooks.mjs`

- **What it does.** The one implementation of the Git hook handlers. It exports `ALL_GIT_HOOKS` (28 hook names),
  `DISPATCHING_GIT_HOOKS`, `SHIM_GIT_HOOKS` and `HOOK_NOTICES`, and a handler for each hook name. Four handlers do work:
  `pre-commit` (blocks staged deletions of `work-item.json`; classifies request-only work items; validates the staged work
  items with the CLI and the schemas of the index; enforces the planning-branch path rule, the test-case trace rules and
  the repository-guidelines check; refuses a commit that adds the `work-item.json` of a rejected request), `pre-push` (the release-tag and version rules),
  `post-merge` (the reminder and the binding-change notice) and `post-checkout` (the binding-change notice). The other 24
  handlers return 0. It imports `node:` modules only and duplicates a small request-title rule of `src/core/work-item-request.ts`
  on purpose (a comment says to keep the two in step).
- **How it is run / what runs it.** `node git_hooks.mjs dispatch <hook-name> [args]` (the entry is the
  `process.argv[2] === 'dispatch'` branch at the end of the file). In every repository other than the sdlc repository the
  installed hooks call the shim with `hook <name>`; `sdlc hook pre-commit|pre-push|post-merge|post-checkout`
  (`src/cli/commands/hook/*.command.ts`) runs this file of the installation it belongs to through `src/core/git-hook-run.ts`.
  In the sdlc repository itself the installed hook wrappers run `git_hooks.mjs` of the checkout with `node` and the arguments `dispatch <name>`
  directly (`SKILL.md` section 7; `.cline/README.md`). `install.mjs` imports its hook-name constants and writes the
  wrappers, and `launch.mjs` imports `DISPATCHING_GIT_HOOKS` for its preflight.

### `scripts/init.mjs`

- **What it does.** Prints shell code (POSIX `sh`, `bash`, `zsh`) that puts `<home>/bin` first on the `PATH` of one
  terminal, once, after checking that the nearest `.sdlc/binding.json` is valid and that the bundle it names is installed;
  `--remove` prints the code that takes it off again. It writes no file, imports only `node:` modules, and when there is no
  usable binding it prints nothing on standard output and exits 1 with one line on standard error.
- **How it is run / what runs it.** A user evaluates `eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"` in a terminal.
  `install.mjs` installs the bundle's copy as `<home>/bin/init.mjs`; `sdlc migrate` prints that `eval` line and refuses
  when `<home>/bin/init.mjs` is missing (`src/core/legacy-migration.ts`), and `sdlc doctor` and `sdlc unbind` name it
  (`src/core/doctor.ts`, `src/cli/commands/unbind.command.ts`).

### `scripts/install.mjs`

- **What it does.** The installer that sets sdlc up on a local machine and in a repository. Its default run builds the
  bundle of the checkout's HEAD (with `build-bundle.mjs`), installs it into `<home>/<id>` through the bundle's own
  `bundle install`, writes `<home>/sources/<id>.json`, installs the shim as `<home>/bin/sdlc.mjs` and `<home>/bin/sdlc`
  and the bundle's `init.mjs` as `<home>/bin/init.mjs`, writes `<home>/current.json` only when absent, registers the
  repository in `~/.sdlc/registry.json` (migrating the legacy `repositories` map), installs the Git hooks and adds
  `.claude/.scratch/` to `info/exclude`. Further modes: `--hooks`, `--skill <dir>`, `--bind` (the binding commit, with
  `--allow-downgrade`), `--dry-run`, `--link-source` (the layout before bundles: the pin, the six entry scripts and the
  `~/.claude/agents` link) and `--from-bundle` (set a clone up from an installed bundle, no build and no commit). It prints
  an `sdlc-install-report/v1` document. It imports `node:` modules and `git_hooks.mjs`, and it repeats the repository
  identity computation of `src/core/repository-identity.ts` because its test fixtures copy it alone.
- **How it is run / what runs it.** A developer runs the installer with `node` in an sdlc checkout (`README.md`
  "Installation", `SKILL.md` section 7, `.cline/README.md`), once per machine and repository. In a teammate's fresh clone
  the committed bootstrap script (`bootstrap-template.mjs`) runs the `install.mjs` of the installed bundle with
  `--from-bundle`. `sdlc bind`, `sdlc doctor` and `sdlc migrate` name it in their recovery messages.

### `scripts/launch.mjs`

- **What it does.** Launches the sdlc orchestrator for one repository: checks the installation (the `claude` command, the
  agent definitions, the hooks, the skill link), resolves the six-layer configuration, refuses a repository that still holds
  the retired `.claude/sdlc-orchestrator.json` while no gates are configured, takes the entry lock, records the effective
  configuration and the session options in the repository's Git common directory, records the steward and
  stability-improver baselines (it runs the state script for both), and runs `claude --agent sdlc-claude-entry` in the
  repository, releasing the lock on exit. Options: `--repository`, `--name`, caps and rounds, models, `--advisor`, `--gate`,
  `--permission-mode`, `--take-over`, `--print-config` and `--dry-run`. When the sdlc root holds `bundle.json` (a launch from
  an installed bundle) it writes version-suffixed copies of the bundle's agent definitions into `~/.claude/agents`, starts
  the suffixed entry agent, and puts `<home>/bin` first on the session `PATH`; a launch from a checkout requires the
  `~/.claude/agents` link and is otherwise unchanged. It imports `sdlc-orchestrator-lib.mjs` and `git_hooks.mjs`.
- **How it is run / what runs it.** A user runs `launch.mjs` with `node`, from an sdlc checkout or from an installed bundle under `<home>/<id>`,, from the repository to orchestrate. In a repository bound by the legacy `--link-source` layout the
  committed copy `.sdlc/scripts/<name>` of `repository-entry.mjs` runs it. The entry agent definition
  (`.claude/agents/sdlc-claude-entry.md`) names it as what starts the session.

### `scripts/repository-entry.mjs`

- **What it does.** The legacy entry script of the pre-bundle binding. Byte copies of it are committed as
  `.sdlc/scripts/<name>` (`launch.mjs`, `sdlc-status.mjs`, `sdlc-dispatch-watch.mjs`, `sdlc-dispatch-preview.mjs`,
  `sdlc-orchestrator-state.mjs`, `sdlc-run-usage.mjs`) next to the pin `.sdlc/version.json`. A copy runs the sdlc script of its
  own file name from the sdlc checkout that `~/.claude/agents` links into, but only when the pin, the checkout's
  `package.json` version and the output of that checkout's `cli.js --version` are the same version; otherwise it runs
  nothing and exits 1 with one line. It holds no machine-specific path.
- **How it is run / what runs it.** It is not run in place. `install.mjs --link-source` commits the copies into a bound
  repository, and a user or a launcher then runs a copy. `sdlc bind` and `install.mjs --bind` remove the copies and the pin
  when they bind a repository to a bundle (`src/core/repository-bind.ts` lists the six names).

### `scripts/sdlc-shim.mjs`

- **What it does.** The version-independent shim that `sdlc` on `PATH` runs. It holds no sdlc logic and imports `node:`
  modules only. It chooses one installed bundle (`SDLC_BUNDLE`, a first argument `--repository <name>`, the nearest
  `.sdlc/binding.json`, or `<home>/current.json` with a warning), verifies it (the manifest id and hash and the sha256 of
  every listed file), and runs its `cli.js` with the arguments, working directory, standard streams, exit status and
  signals forwarded. It answers `sdlc version [--json]` itself, and it writes nothing. A missing, invalid or modified bundle
  is one line on standard error and exit status 1.
- **How it is run / what runs it.** `install.mjs` installs a copy as `<home>/bin/sdlc.mjs` (with the launcher
  `<home>/bin/sdlc`); a user's `sdlc` command, a session started from an installed bundle, and every managed Git hook block
  of a bound repository (`sdlc.mjs hook <name>`) run it. `README.md` ("Version-independent shim") documents it.

## .claude/hooks/

### `.claude/hooks/sdlc-agent-guard.mjs`

- **What it does.** The PreToolUse guard of the sdlc agents. It reads Claude Code's hook input as JSON on standard input and
  exits 0 to allow the tool call or 2 to block it, with the reason on standard error. It parses Git commands (it does not
  pattern-match them) and applies the rules of ten roles (`read-only`, `dispatcher`, `strategy-reviewer`, `planner`,
  `implementer`, `reviewer`, `scope-request-reviewer`, `integrator`, `steward`, `stability-improver`): no push, tag, stash,
  hook bypass or history rewrite on the primary branch for anyone, the per-role write paths, who may run `request approve`,
  `pause`, `merge-as-is` and `work-item start`, the request-draft and sdlc-home draft locations, and the steward's
  proposal-only mode. It recognises the state script by the file name `sdlc-orchestrator-state.mjs`, and it imports
  `resolveConfiguration` and `sdlcHome` from `sdlc-configuration.mjs`.
- **How it is run / what runs it.** Claude Code runs it before each tool call. The frontmatter of every one of the ten agent definitions in
  `.claude/agents/` registers it as a PreToolUse `command` hook that runs `node` on the guard with the arguments
  `<role> --agent <name>`, with the sdlc root derived from the `~/.claude/agents` link (or baked in by the bundle build);
  `launch.mjs` rewrites its `--agent` value in the suffixed copies of a bundle launch.

## .claude/scripts/

### `.claude/scripts/sdlc-configuration.mjs`

- **What it does.** The one configuration resolution of sdlc, a build-free ES module with no top-level await: it merges the
  six layers (the shipped defaults, `<home>/config.json`, the per-user repository file, the `.sdlc/config.json` committed on
  the primary branch, `SDLC_CONFIG`, and the launch flags), validates every layer (rejecting machine-scope keys in the
  committed file), reports the origin of each value, and exports the constants and validators the others share. It has no
  command-line entry.
- **How it is run / what runs it.** It is loaded, not run: `src/core/configuration.ts` loads it with `createRequire` (it
  backs `sdlc config show`), and `sdlc-orchestrator-lib.mjs` and `sdlc-agent-guard.mjs` import it. Through the library it
  serves `launch.mjs`, the dispatch classification and every script that reads configuration.

### `.claude/scripts/sdlc-dispatch-preview.mjs`

- **What it does.** An adapter over the compiled `sdlc work-item dispatch agents` (the `work-item-dispatch-agents` module in `dist/`
  of the same checkout, loaded with `createRequire`): `classifyRepository`, `rankIntegrationCandidates`,
  `integrationPreconditionProblems`, `reviewLimitState` and `pausableStages` delegate to it and classify nothing themselves.
  What it still holds is the write that the command does not make (each classification first applies a changed
  configuration file to the running session through `reloadConfig`) and the Git-reading checks behind state-script
  subcommands (`planningOverlap`, `scopeRequestCheck`, `amendmentRequestCheck`). Its command-line tail prints the
  classification as JSON (`--repository`, `--primary`). `SKILL.md` section 5 still calls it "the interim classifier", which
  the file's own header no longer matches.
- **How it is run / what runs it.** Imported by `sdlc-dispatch-watch.mjs`, `sdlc-status.mjs`, `sdlc-merge-train.mjs` and
  `sdlc-orchestrator-state.mjs`. `launch.mjs` checks in its preflight that it exists and that `yaml` resolves from it. The
  legacy `.sdlc/scripts/<name>` copy of `repository-entry.mjs` runs it directly.
  `tests/claude-entry-dispatch.test.ts` proves the dispatcher's rules through it.

### `.claude/scripts/sdlc-dispatch-watch.mjs`

- **What it does.** Polls the dispatch classification (default every 60 seconds, minimum 10) and prints one JSON line
  whenever the actionable signature changes (the agents to start, the questions for the user, the primary-gates attention
  entries and the request drafts awaiting approval), and once at start, so the session that watches it is woken only when
  there is something to do. It exports `actionableSignature`.
- **How it is run / what runs it.** The dispatcher starts it as the first Monitor of its start-up
  (`node` on this script, step 2 of `.claude/agents/sdlc-claude-entry.md`); it takes `--repository` and
  `--interval`. `launch.mjs` checks that it exists, and the legacy copy `.sdlc/scripts/<name>` runs it.

### `.claude/scripts/sdlc-merge-train.mjs`

- **What it does.** Lands accepted plans (stage `plan-integrate`) and merges the `integrate` work items that need no
  conflict resolution, one after another, under one integrator lock. In a pass it classifies the repository, picks the
  candidates whose integrator preconditions hold and no agent claims, ranks them, keeps those that `git merge-tree
  --write-tree` shows merge cleanly with the primary tip and with each other, takes the integrator lock as
  `sdlc-merge-train`, merges plans first (without gates), then rebases and gates and merges each work item, ejecting
  one whose rebase, gates or merge fail, and records its state in `merge-train.json` in the Git common directory. It runs
  the state script's `validate` and the CLI's `work-item validate` and `work-item update-dependents` as steps of a landing,
  and imports the lock and state helpers of `sdlc-orchestrator-lib.mjs` and the classification of
  `sdlc-dispatch-preview.mjs`. A pass prints one outcome line (`merged <ID> at <commit>` and the others the header lists).
  It exports `trainPass`.
- **How it is run / what runs it.** The dispatcher starts it as the third Monitor of its start-up (step 4 of
  `.claude/agents/sdlc-claude-entry.md`), with `--repository`, `--interval` and `--once` (one pass, used by the tests);
  the integrator definition (`.claude/agents/sdlc-integrator.md`) and `src/core/work-item-dispatch-agents.ts` refer to it.

### `.claude/scripts/sdlc-orchestrator-lib.mjs`

- **What it does.** The shared runtime-state library of the orchestrator, with no command-line entry. It exports the helpers
  that read and write the state in the repository's Git common directory (`sdlc-orchestrator/` holds the effective
  configuration, the session options, the entry lock, claims, per-item state, handoffs, the event log, the primary-gates
  records and the master-broken signal), lock acquisition and release (integrator per merge target, main-checkout, steward),
  the pause records, the steward and stability-improver state paths, the filing target, and the request-draft queue helpers
  (`parseRequestDraft`, `listRequestDrafts`). It delegates configuration to `sdlc-configuration.mjs`.
- **How it is run / what runs it.** It is imported by `launch.mjs`, `sdlc-dispatch-preview.mjs`, `sdlc-merge-train.mjs`,
  `sdlc-orchestrator-state.mjs`, `sdlc-request-filer.mjs` and `sdlc-status.mjs`. The compiled CLI also loads it
  (`src/core/work-item-dispatch-agents.ts` with `createRequire`), and `src/core/doctor.ts` and `src/core/legacy-migration.ts`
  use its presence to recognise an sdlc source checkout.

### `.claude/scripts/sdlc-orchestrator-state.mjs`

- **What it does.** The command-line tool through which agents and the dispatcher read and change orchestrator state, so
  every change is atomic, logged and written the same way; it never touches a working tree, an index or a ref (except that
  `request` moves drafts under the Git-ignored `.claude/.scratch/`). About 40 subcommands: configuration (`config`,
  `gates`), `gate-run` (runs a gate command under the `gateConcurrency` limit shared by the worktrees), `status`, claims
  (`claim`, `release`, `release-ended`), locks (`lock`, `unlock`), per-item facts (`planning`, `overlap`, `handoff`, `flag`,
  `hold`, `wait-planning`, `clear`, `rereview`), pauses (`pause`, `resume`), scope and amendment requests (`scope-request`,
  `scope-check`, `scope-resolve`, `amend-request`, `amend-resolve`), `merge-as-is`, the primary-branch gate records
  (`primary-gates`, `primary-gates-rerun`, `-verify`, `-verify-run`, `-check`, `-admit`, `-show`), `validate`, `event`,
  `usage`, `filing-target`, the steward and stability-improver state (`steward-baseline`, `steward-reviewed`,
  `stability-baseline`, `stability-reviewed`) and the request-draft decisions (`request approve|reject`). Exit codes: 0 done,
  1 usage or state error, 2 held by someone else, 3 refused or a gate failed. It imports `sdlc-dispatch-preview.mjs` and
  `sdlc-run-usage.mjs`.
- **How it is run / what runs it.** Agents run it as `STATE` in nine of the ten agent definitions of `.claude/agents/`, all but `sdlc-advisor.md` (claims, gates,
  flags, scope and amendment requests, locks, the steward and the request filing target), the dispatcher (as `node SCRIPTS/<script>` in its own definition) runs `claim`,
  `release`, `release-ended`, `event`, `flag`, `pause`, `resume` and `request`, `launch.mjs` runs `steward-baseline` and
  `stability-baseline`, and the agent guard's rules are keyed to its file name. `sdlc-merge-train.mjs` runs its
  `validate` subcommand, and `sdlc-request-filer.mjs` and `sdlc-merge-train.mjs` use the lock and state helpers of the
  library it also uses. The legacy copy `.sdlc/scripts/<name>` runs
  it directly.

### `.claude/scripts/sdlc-request-filer.mjs`

- **What it does.** Files the work-item requests the user approved. It watches only `accepted/` of
  `<main checkout>/.claude/.scratch/sdlc-work-item-new/` and is the only process that commits requests: a draft whose header
  does not parse moves to `failed/` with its reason, and each valid draft is filed by running `cli.js work-item new` in
  the main checkout (the draft's title, priority, `requestedBy` as `--authored-by`, `fromRepository`, and its body), then
  the request commit on master is replaced by one with the same tree and parent whose message adds the line
  `Request-Draft: <key>` and the configured trailer, and the draft is deleted. A failed filing is undone. It holds the
  main-checkout lock as `sdlc-request-filer` during a pass and prints one outcome line per draft (`filed`, `failed`,
  `waiting for lock`). It exports `filingPass`.
- **How it is run / what runs it.** The dispatcher starts it as the second Monitor of its start-up (step 3 of
  `.claude/agents/sdlc-claude-entry.md`), with `--repository`, `--interval` and `--once`. The integrator definition, the agent
  guard (which lets every role write drafts into `requires-approval/`) and the dispatch code refer to it.

### `.claude/scripts/sdlc-run-usage.mjs`

- **What it does.** Builds the usage records of the agent runs the dispatcher started, from their Claude Code subagent
  transcripts, and sums them per agent, stage and work item. Read-only; it reads only the prompt-header lines (repository,
  work item, stage, round, task), the entry timestamps, and the model and token counts of assistant entries, so no other
  transcript content reaches the output. It is a library: it has no shebang and no command-line entry, and running it with
  `node` loads it and prints nothing.
- **How it is run / what runs it.** The state script imports it and runs it for `usage [--transcripts <dir>]`; nothing
  else runs it. The six-name target list of `repository-entry.mjs` and of `src/core/repository-bind.ts` includes it,
  although it has no command-line entry, so a legacy copy `.sdlc/scripts/<name>` would load it and do nothing.

### `.claude/scripts/sdlc-status.mjs`

- **What it does.** Shows the sdlc agents that are running in one repository, one row per work item in ascending order,
  followed by what waits for the user. It reads the claims the dispatcher writes and the dispatch classification and changes
  nothing. Options: `--repository`, `--watch [seconds]` (redraw until interrupted), `--line` (compact output for Claude
  Code's status line, reading the status-line JSON on standard input, at most `--max-rows` rows) and `--json`.
- **How it is run / what runs it.** A user runs it in a second terminal pane or configures it as a status-line command; no
  agent definition, hook or other script runs it. The legacy copy `.sdlc/scripts/<name>` of `repository-entry.mjs`
  runs it; it imports `sdlc-dispatch-preview.mjs` and `sdlc-orchestrator-lib.mjs`.
