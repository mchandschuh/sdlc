---
title: "Migrate scripts/launch.mjs into sdlc launch and remove the dispatch preview adapter"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0410
  - WI-0160
  - WI-0229
  - WI-0230
  - WI-0310
  - WI-0316
  - WI-0329
  - WI-0336
  - WI-0342
  - WI-0346
  - WI-0348
  - WI-0369
  - WI-0382
  - WI-0389
---

## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29. This request joins 2 migrations that were drafted
separately, because each alone is a small, behavior-preserving move and they change the same files. The parts below keep
their own evidence.

## Required behavior

- Everything the parts below require, in one work item.
- The work item is a migration: the commands do what the scripts do on master when the work item starts, with the same
  options, output and exit statuses. It adds, removes and changes no behavior.
- Where two parts each defer the same decision (for example whether a forwarding script remains), the plan makes it once.

## Scope limits

- The scope limits of every part below apply.

## Part 1: Add sdlc launch in place of scripts/launch.mjs

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row `scripts/launch.mjs`,
destination `sdlc`, proposed command `sdlc launch`, the top-level command and not part of the `sdlc orchestrator` group. Its rationale:
it starts the orchestrator for any repository (checks the installation, resolves the configuration, takes the entry lock and runs
`claude --agent sdlc-claude-entry`), which is software automation of work-item processing; from an installed bundle it already needs
nothing of a checkout, so the shim can run it as a command; only the legacy checkout mode, which needs the `~/.claude/agents` link, has
no counterpart. `inventory.md` describes it in full: it checks the `claude` command, the agent definitions, the hooks and the skill
link; resolves the six-layer configuration and refuses a repository that still holds the retired `.claude/sdlc-orchestrator.json`
while no gates are configured; takes the entry lock; records the effective configuration and the session options in the repository's
Git common directory; records the steward and stability-improver baselines (it runs the state script for both); and runs `claude
--agent sdlc-claude-entry` in the repository, releasing the lock on exit. Options: `--repository`, `--name`, caps and rounds, models,
`--advisor`, `--gate`, `--permission-mode`, `--take-over`, `--print-config` and `--dry-run`. When the sdlc root holds `bundle.json` (a
launch from an installed bundle) it writes version-suffixed copies of the bundle's agent definitions into `~/.claude/agents`, starts
the suffixed entry agent, puts `<home>/bin` first on the session `PATH` and passes `SDLC_HOME`; a launch from a checkout requires
the `~/.claude/agents` link. The sequencing of the table puts it last of the orchestrator scripts, because it runs the state script
and imports the library.

### Required behavior

Script and command: `scripts/launch.mjs` becomes `sdlc launch`, with every option above (names, defaults, exit codes) as the script has
them, including `--print-config` (the same document as `sdlc config show --json` with `origins`) and `--dry-run`.

What the command does that the script does today: all of the above, for a bound repository in the bundle layout: it runs from the
installed bundle the repository is bound to (the shim chooses it), writes the suffixed agent copies, rewrites the `--agent` value of the
guard command in them (`sdlc orchestrator guard` after the guard draft, the script path before it), keeps the entry lock, takes over
a lock of a dead session with `--take-over`, and runs `claude`. It records the steward and stability baselines by package code (the
`steward-baseline` and `stability-baseline` commands of the filing-and-steward draft), not by spawning the state script, and it
checks the orchestrator's pieces by what they now are (the command available, the hooks calling the shim, the agent definitions of
the bundle) instead of by the existence of `.claude/scripts/sdlc-dispatch-preview.mjs` and the resolution of `yaml` from it. The
launch from a checkout (the sdlc repository's own development mode, WI-0295) has no counterpart in `sdlc launch` unless WI-0295
decides one; the work item records which of three outcomes applies: the checkout keeps a thin `scripts/launch.mjs` that runs
`node bin/cli.js launch`, WI-0295's development-mode launch is the one path, or the checkout mode is dropped with the legacy layout
(README open decision 4).

Places that run the script and must run the command instead:

- `.claude/agents/sdlc-claude-entry.md` (the description and the first paragraphs: "`node <sdlc>/scripts/launch.mjs` from the
  repository", "You are started by `node <sdlc>/scripts/launch.mjs`") and `README.md` ("Installation", the launch and the recovery
  messages), `SKILL.md` section 7 (the launch from an installed bundle, the preflight, the orchestrator configuration, the entry
  scripts) and `.cline/README.md`. They say `sdlc launch` for a bound repository.
- The legacy copy `.sdlc/scripts/launch.mjs` of `scripts/repository-entry.mjs`: the six-name list of `repository-entry.mjs`,
  `scripts/install.mjs --link-source` and `src/core/repository-bind.ts` names `launch.mjs`, and `sdlc bind` removes the copies. Those
  are `no change` files or legacy; the work item keeps the list unless the legacy layout decision says otherwise.
- Code and text that name the script: `src/core/work-item-dispatch-agents.ts` (the `steward-baseline-missing` attention reason and a
  comment say that `scripts/launch.mjs` records the baseline), `src/core/work-item-dispatch.ts` (a comment on the configuration file
  `launch.mjs` writes), `.claude/scripts/sdlc-configuration.mjs`, `.claude/scripts/sdlc-orchestrator-lib.mjs` and
  `.claude/scripts/sdlc-orchestrator-state.mjs` (comments), and the schemas `schemas/sdlc-config/v2/`, `sdlc-cli-config-show/v1/`,
  `sdlc-orchestrator-session/v1/` and `sdlc-cli-work-item-dispatch-agents/v1/` (descriptions). They name the command.
- The user's way to start a session in a terminal: `eval "$(node "${SDLC_HOME:-$HOME/.sdlc}/bin/init.mjs")"` puts `sdlc` on `PATH`,
  after which `sdlc launch` works in a bound repository; the bootstrap template and `init.mjs` are `no change` rows and are not edited.
- Tests: `tests/launch-bundle.test.ts` with `tests/support/launch-bundle.ts`, `tests/launch-preflight.test.ts`,
  `tests/configuration-layers.test.ts` with `tests/support/configuration-layers.ts`, `tests/claude-entry-dispatch.test.ts` and
  `tests/claude-entry-dispatch/WI-0267.test.ts`, `WI-0268.test.ts` and `WI-0283.test.ts`, `tests/git-hooks/WI-0285.test.ts`,
  `tests/install-binding.test.ts`, `tests/install/WI-0287-bind.test.ts`, `WI-0287-terminal.test.ts`, `WI-0290.test.ts` and
  `WI-0290-acceptance.test.ts`, `tests/build-bundle.test.ts` and `tests/runtime-dependencies.test.ts`, which run the script with a
  fake `claude` in temporary directories, re-pinned under `SKILL.md` section 6. The new command gets tests of its own, with the same
  fake-`claude` fixtures and without the real HOME.

Other drafts and work items it must follow:

- Follows "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the package" (the
  library and the configuration resolution as package code), "Add the sdlc orchestrator commands for configuration, gates, claims and
  locks in place of the state script", "Add the sdlc orchestrator commands for the filing target, the steward and stability improver
  state and request decisions in place of the state script" (the two baselines), "Run the agent guard as sdlc orchestrator guard,
  after measuring its cost per tool call" (the `--agent` rewrite in the suffixed copies; if the guard stays a file, the rewrite stays
  as it is) and "Run the four sdlc hook commands in process from package code instead of spawning scripts/git_hooks.mjs" (the hook-name
  constants and the preflight's hook check). Because it also starts the Monitors' agent, it follows "Add sdlc orchestrator watch in
  place of sdlc-dispatch-watch.mjs", "Add sdlc orchestrator file-requests in place of sdlc-request-filer.mjs" and "Add sdlc
  orchestrator merge-train in place of sdlc-merge-train.mjs" only in that the entry definition names them; there is no code
  dependency.
- In-flight and related: WI-0295 (the development mode of the sdlc repository: a checkout's own launch without the machine-wide
  link), WI-0299 (an init script for bound repositories), WI-0275 (a rebaser agent that the launch must know), WI-0294 (haiku models
  for low-effort work) and the open drafts about `launch.mjs`. The port carries the script as it is when this work item starts.

### Scope limits

- Only `scripts/launch.mjs` is transitioned. The entry agent's instructions, the dispatch classification and the configuration
  layers do not change, and no new launch option is added.
- `install.mjs`, `bootstrap-template.mjs`, `init.mjs` and the shim stay `no change` files, and no `sdlc-dev` command is created.
- No filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-launch-command`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

no other draft migrates `launch.mjs`. Other drafts edit it first.

#### No longer true, or changed, on master

(does the draft still describe needed work, and what remains):
  - "Add sdlc launch" is done as a wrapper. `src/cli/commands/launch.command.ts` exists (86 lines; first commit `39d2eb2bd`,
    2026-12-11, WI-0331; later WI-0367, 2026-12-28). Its help (`:33`): "Runs <home>/<id>/scripts/launch.mjs, where <id> is the
    bundle id of the .sdlc/binding.json nearest at or above the repository directory ..." (the sentence continues). `src/core/bundle-launch.ts:136`:
    `const child = spawn(process.execPath, [script, ...tokens], { stdio: 'inherit', cwd });` with the script chosen at `:117`
    (checkout) or `:121` (bundle). The header comment at `launch.command.ts:5`: "`sdlc launch` passes every one of them to the
    launcher unchanged."
  - What remains of the draft's required behavior on master: the script still exists (909 lines) and holds all the logic;
    it still spawns the state script for the baselines (`scripts/launch.mjs:814`, `:819`; draft line 35-36 wants "by package
    code ... not by spawning the state script"); its preflight still checks script files (`:671`) and resolves `yaml` from
    the preview (`:675`; draft line 37-38); it still imports the library and the hook constants (`:72`-`76`); the entry
    definition still says `node <sdlc>/scripts/launch.mjs` (`.claude/agents/sdlc-claude-entry.md:4`, `:23`; draft line 46-47);
    `src/core/work-item-dispatch-agents.ts:2247` still prints "scripts/launch.mjs creates one" (draft line 53-54).
  - Line 20-21 option list omits `--trust`, which master has (`launch.command.ts:22`).
  - Line 23-24: "a launch from a checkout requires the `~/.claude/agents` link". Master `scripts/launch.mjs:19`: "The
    development launch (WI-0295): the sdlc repository itself runs from its own main checkout, never from a bundle", and
    `:643`-`644`: "~/.claude/agents is not linked to ...; run: ... --link-source" + ", or remove the link, and this launch of
    the sdlc repository writes suffixed copies of ${agents} into the agent directory instead".
  - Line 38-42: "The launch from a checkout (the sdlc repository's own development mode, WI-0295) has no counterpart in `sdlc
    launch` unless WI-0295 decides one". Master `launch.command.ts:36`: "In a repository bound to a local sdlc checkout (`sdlc
    bind --checkout`), the command runs <checkout>/scripts/launch.mjs instead." (WI-0367). WI-0295 has `status: complete`.
  - Line 80-82 statuses: WI-0295, WI-0299, WI-0275, WI-0294 complete.
  - `scripts/launch.mjs` had 3 commits since 2026-12-05 (latest WI-0367, 2026-12-28).

## Part 2: Remove the sdlc-dispatch-preview.mjs adapter once its importers use sdlc work-item dispatch agents and package code

### Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/scripts/sdlc-dispatch-preview.mjs`, destination `sdlc`, proposed command `sdlc work-item dispatch agents` (exists). Its
rationale: the classification already is this command (the file is an adapter that loads the compiled code), and its remaining
Git-reading checks (`planningOverlap`, `scopeRequestCheck`, `amendmentRequestCheck`) back the `overlap`, `scope-request`,
`scope-check` and `amend-request` subcommands of the state script; the transition removes the adapter once its four importers call
the command or package code. `inventory.md` and the header of the file describe it: `classifyRepository`,
`rankIntegrationCandidates`, `integrationPreconditionProblems`, `reviewLimitState` and `pausableStages` delegate to the compiled
`work-item-dispatch-agents` module in `dist/` (loaded with `createRequire`); what it still holds is the write that the command does
not make (each classification first applies a changed orchestrator configuration file to the running session through `reloadConfig`,
which stores a valid change and logs a `config-changed` event) and the three Git-reading checks; its command-line tail prints the
classification as JSON (`--repository`, `--primary`). It is imported by `sdlc-dispatch-watch.mjs`, `sdlc-status.mjs`,
`sdlc-merge-train.mjs` and `sdlc-orchestrator-state.mjs`. `README.md` findings 1 and 5 note that `SKILL.md` section 5 still calls it
"the interim classifier" and that its header names a state subcommand `planning-overlap` that does not exist (the name is `overlap`).

### Required behavior

Script and command: `.claude/scripts/sdlc-dispatch-preview.mjs` is removed, and everything that called it calls `sdlc work-item
dispatch agents [--json]` (which exists and which the dispatcher already runs) or the package code behind it.

What the command does that the script does today: the classification, the integration ranking and precondition checks, the review
limit state and the pausable stages are already the command's code, so nothing in them moves. What does move, so that nothing
is lost: (1) the configuration write of `reloadConfig`: the work item lists every caller that relied on it (at least the dispatch
watch, which runs every minute, and the status command) and keeps the write for each as package code at the place the caller
needs it, without making the command `sdlc work-item dispatch agents` write; (2) `planningOverlap`, `scopeRequestCheck` and
`amendmentRequestCheck`, which the per-item-facts and requests drafts have already made package code; (3) `fallbackPrimaryBranch`;
(4) the command-line tail, which no caller keeps once the four importers have moved, and the `--repository` and `--primary` options,
which `sdlc work-item dispatch agents` has or gains only if a remaining caller needs them. The preview's reading of the guidelines
check and the dependencies on other repositories stay in the command's code.

Places that run the script and must run the command instead:

- The four importers: `.claude/scripts/sdlc-dispatch-watch.mjs`, `.claude/scripts/sdlc-status.mjs`, `.claude/scripts/sdlc-merge-train.mjs`
  and `.claude/scripts/sdlc-orchestrator-state.mjs` (its `overlap`, `scope-request`, `scope-check`, `amend-request`, `pause`, `resume`,
  claim and status paths). After the earlier drafts of this series they import package code; the removal is the step that confirms
  no import remains.
- `scripts/launch.mjs` checks in its preflight that `scripts/sdlc-dispatch-preview.mjs` exists (with the watch, the state script and
  the guard) and that `yaml` resolves from it (lines 390 to 394). The check names the CLI's own dependency instead, or goes with the
  launch transition.
- The six-name entry list of `scripts/repository-entry.mjs`, `scripts/install.mjs` (`--link-source`, line 568) and
  `src/core/repository-bind.ts` names `sdlc-dispatch-preview.mjs`, and the legacy `.sdlc/scripts/sdlc-dispatch-preview.mjs` copy runs it
  directly. Those are `no change` files or legacy; the work item decides and records whether the file stays as a thin forwarder that
  runs the command while the legacy `--link-source` layout is supported (README open decision 4), or goes, with the copies of
  repositories on that layout failing with one clear line.
- `SKILL.md` sections 5 and 7: "the interim classifier `.claude/scripts/sdlc-dispatch-preview.mjs`" becomes `sdlc work-item dispatch
  agents`, and the six-name list; `src/core/work-item-dispatch-agents.ts` has a header comment that names the script as the origin of
  the classification and is corrected.
- Tests that import the adapter: `tests/claude-entry-dispatch.test.ts` proves the dispatcher's rules of many earlier work items
  through `classifyRepository` of the adapter (its header explains that moving those tests would modify their markers, which the
  pre-commit testCase rule and the re-pin rule do not allow). The route changes without changing any test body or marker: the
  tests reach `classifyRepository` through the helper `tests/support/claude-entry-dispatch.ts`, which loads the command's code
  instead of the adapter (the same synchronous signature), so each test and marker stays as it is. The other tests that load the
  adapter are `tests/claude-entry-dispatch/WI-0281.test.ts`, `tests/claude-entry-dispatch/WI-0286.test.ts`,
  `tests/orchestrator-merge-train.test.ts` with `tests/support/orchestrator-merge-train.ts`, `tests/runtime-dependencies.test.ts`,
  `tests/agent-definitions.test.ts`, `tests/install-binding.test.ts` and `tests/support/installer.ts`; they are re-pinned under the
  rules of `SKILL.md` section 6.
- The bundle build copies `.claude/scripts`; the compiled code needs no copy.

Other drafts and work items it must follow:

- Follows, because each one removes an importer or a use: "Add the sdlc orchestrator command group with usage and agents, on the
  orchestrator library moved into the package" (the status command), "Add sdlc orchestrator watch in place of
  sdlc-dispatch-watch.mjs", "Add sdlc orchestrator merge-train in place of sdlc-merge-train.mjs", and the state-script drafts "Add the
  sdlc orchestrator commands for per-item facts, pauses and validate in place of the state script" (`overlap`, `pause`, `resume`) and
  "Add the sdlc orchestrator commands for scope requests, amendment requests and merge-as-is in place of the state script"
  (`scope-request`, `scope-check`, `amend-request`), with "Add the sdlc orchestrator commands for configuration, gates, claims and
  locks in place of the state script" for the claim and status paths that read the classification. It should follow "Add sdlc launch
  in place of scripts/launch.mjs", which owns the preflight check of the file.
- Nothing follows it. It is the last step of the dependency order of the table ("Sequencing" step 8).
- In-flight: WI-0252 and the open drafts about the preview ("BUG: the dispatch preview ignores the front-matter dependsOn of
  a request that has workItemOverrides", the preview's guidelines check per request, the preview overrides) change code that
  the command now owns; the work item carries whatever the adapter holds when it starts.

### Scope limits

- Only the adapter is removed. The classification rules, `sdlc work-item dispatch agents` output and its schema, and every test body
  and marker stay as they are; no dispatch rule changes.
- The command stays read-only; the configuration write lives with the callers that need it.
- No `sdlc-dev` command and no filing, approval or planning of any work item.

### Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-retire-dispatch-preview-adapter`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

#### Shared with other migrations

no other draft removes the adapter. `planningOverlap`, `scopeRequestCheck`, `amendmentRequestCheck` are assigned
  to item-facts and requests, consistently (line 34-35). The `reloadConfig` write for the watch and status callers is
  assigned here although those callers move in drafts 1 and 2 (2).

#### No longer true, or changed, on master

- Line 21-22: "It is imported by `sdlc-dispatch-watch.mjs`, `sdlc-status.mjs`, `sdlc-merge-train.mjs` and
    `sdlc-orchestrator-state.mjs`"; line 42: "The four importers". Master has six script importers:
    `sdlc-dispatch-watch.mjs:10`, `sdlc-status.mjs:18`, `sdlc-merge-train.mjs:105`, `sdlc-orchestrator-state.mjs:533`-`535`,
    **`sdlc-branch-refresher.mjs:56`** (`import { classifyForRefresh } from './sdlc-dispatch-preview.mjs';`) and
    **`sdlc-orchestrator-progress.mjs:18`** (`import { classifyRepository } from './sdlc-dispatch-preview.mjs';`). Also
    `src/core/work-item-paths-check.ts:14` loads it, and `scripts/launch.mjs:675` resolves `yaml` from its path. The two
    bold importers are covered by no draft.
  - The adapter exports more than the draft lists: `classifyForRefresh` (`sdlc-dispatch-preview.mjs:586`), `planningWaitEntry`
    (`:533`), `planningWaitUnion` (`:538`); `.claude/scripts/sdlc-orchestrator-state.mjs:533`-`535` imports the last two. The draft's lines 16-17 and 32-37 name
    none of the three.
  - Line 46-47: "(lines 390 to 394)" of `scripts/launch.mjs`. Master: the file list is at `:671`, the `yaml` resolution at `:675`.
  - Line 49: "`scripts/install.mjs` (`--link-source`, line 568)". Master: the list is at `scripts/install.mjs:579`-`584`.
  - Line 79: "In-flight: WI-0252". WI-0252 has `status: complete`.
  - `sdlc-dispatch-preview.mjs` had 2 commits since 2026-12-05 (latest WI-0384, 2026-12-28).

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
