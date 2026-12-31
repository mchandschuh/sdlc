---
title: "Run the agent guard as sdlc orchestrator guard, after measuring its cost per tool call"
priority: medium
authoredBy: sdlc-implementer WI-0292
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0408
  - WI-0160
  - WI-0240
  - WI-0271
  - WI-0342
  - WI-0346
  - WI-0369
  - WI-0372
---

## Observed need

Repository sdlc, work item WI-0292. `.docs/transition-scripts-to-sdlc-commands/recommendations.md` has the row
`.claude/hooks/sdlc-agent-guard.mjs`, destination `sdlc`, proposed command `sdlc orchestrator guard <role> --agent <name>`. Its
rationale: the guard is the PreToolUse policy of the agents that process work items in any repository, so it is automation, and it is
loaded from every agent definition by a script path derived from the `~/.claude/agents` link, which a command removes; but it runs
before every tool call and the shim verifies the whole bundle on each start, so the cost per call must be measured before the move.
`recommendations.md` ("Constraints that every step shares") says the cost "has not been measured in this review", and `README.md`
open decision 3 asks whether to move the guard once it has been measured or to keep it as a file. `inventory.md` describes the guard:
it reads Claude Code's hook input as JSON on standard input and exits 0 to allow the tool call or 2 to block it with the reason on
standard error; it parses Git commands and applies the rules of eleven roles (`read-only`, `dispatcher`, `strategy-reviewer`, `planner`,
`implementer`, `reviewer`, `scope-request-reviewer`, `integrator`, `steward`, `stability-improver`, `request-acceptor`); it recognises the state script by
its file name `sdlc-orchestrator-state.mjs`; and it imports `resolveConfiguration` and `sdlcHome` from `sdlc-configuration.mjs`.

## Required behavior

Script and command: `.claude/hooks/sdlc-agent-guard.mjs` becomes `sdlc orchestrator guard <role> --agent <name>`, reading the hook
input on standard input and keeping the exit codes (0 allow, 2 block with the reason on standard error) and the messages of the
script.

What the command does that the script does today: it reads Claude Code's hook input as JSON on standard input, parses the Git commands
of a Bash call (it does not pattern-match them), applies the rules of the role it is given, exits 0 to allow the tool call or 2 to
block it with the reason on standard error.
What the work item does, in this order:

1. Measure first. Record, in the work item's result, the time per tool call of the guard run as `node <hook>` (today) and through the
   shim (`<home>/bin/sdlc` running the bundle's CLI, which verifies every file listed in `bundle.json` on each start, then loads
   `dist/`), on a real installed bundle, over enough runs to give a median and a worst case, for the roles and calls that agents make
   most. State the number of tool calls a typical work-item run makes, so the added time per run is a number.
2. Decide against a threshold the work item states before it measures. If the cost is acceptable, move the guard as below. If it is
   not, the work item records the measurement and ends with the guard left as a file (README open decision 3), and states what would
   make the move possible (a shim that skips whole-bundle verification for a hook, a long-lived guard process, or a smaller bundle
   check); it then makes no change to the guard or the agent definitions and reports that outcome.
3. If the guard moves: the rules and their code become package code under `src/core/`, loaded by the command; the configuration
   resolution it imports (`resolveConfiguration`, `sdlcHome`) is the package code the first draft of this series provides, not
   `.claude/scripts/sdlc-configuration.mjs`. The guard keeps its rules: no push, tag, stash, hook bypass or history rewrite on the
   primary branch for anyone, the per-role write paths, who may run `request approve`, `pause`, `merge-as-is` and `work-item start`,
   the request-draft and sdlc-home draft locations, the steward's proposal-only mode, and the request-acceptor's limits.
4. The rules keyed to names are matched in the new form in the same change. The guard recognises the state script by the file name
   (`STATE_SCRIPT`, `endsWith`, `basename`, the word after it) for `merge-as-is`, `request approve|reject`, `pause`, the request
   acceptor's `lock`, `unlock` and `flag`, and the write-inside-the-Git-directory message. It must recognise `sdlc orchestrator <subcommand>`
   and `node <sdlc>/bin/cli.js orchestrator <subcommand>` for the same subcommands, and both forms while the state script and the
   command both exist. It already treats a word that ends in `bin/cli.js` as the CLI.

Places that run the script and must run the command instead:

- The frontmatter of each of the twelve agent definitions that registers it as a PreToolUse command: `.claude/agents/sdlc-claude-entry.md`,
  `sdlc-planner.md`, `sdlc-strategy-reviewer.md`, `sdlc-implementer.md`, `sdlc-reviewer.md`, `sdlc-scope-request-reviewer.md`,
  `sdlc-integrator.md`, `sdlc-steward.md`, `sdlc-stability-improver.md`, `sdlc-request-acceptor.md`, `sdlc-work-item-scorer.md` (role `planner`, `--agent sdlc-work-item-scorer`) and `sdlc-advisor.md`, each `node "$(cd "$HOME/.claude/agents" && pwd -P)/../hooks/sdlc-agent-guard.mjs" <role>
  --agent <name>` today. A hook command is run by Claude Code with the session's environment, so the work item states how `sdlc` is
  found there: in a session from an installed bundle `<home>/bin` is first on `PATH`; in a launch from a checkout it is the
  checkout's `node bin/cli.js` or the development-mode `sdlc` of WI-0295.
- `scripts/launch.mjs`, which rewrites the `--agent` value of the guard command in the suffixed copies of a bundle launch and checks
  the guard file in its preflight; both name the command form (the launch itself is the later draft "Add sdlc launch in place of
  scripts/launch.mjs").
- The bundle build `scripts/build-bundle.mjs` copies `.claude/hooks` and replaces the home placeholder in it (a `no change` row); code
  that moves into the package is compiled into `dist`, and the copy of the hook directory ends when no definition names it.
- Tests: `tests/agent-definitions.test.ts` and `tests/agent-definitions/WI-0268.test.ts`, `WI-0284.test.ts` and `WI-0286.test.ts` (they
  run the guard and pin the definitions), `tests/support/agent-definitions.ts`, `tests/build-bundle.test.ts`,
  `tests/claude-entry-dispatch.test.ts`, `tests/launch-bundle.test.ts` with `tests/support/launch-bundle.ts`,
  `tests/runtime-dependencies.test.ts` and `tests/install/WI-0290-acceptance.test.ts`, re-pinned under `SKILL.md` section 6. The
  guard's rule tests are moved to call the command's code with the same cases, so that no rule loses a test.
- `SKILL.md` sections 3.8, 6 and 7 (the guard roles and the commands it blocks) and `.cline/README.md`.

Other drafts and work items it must follow:

- Follows all five state-script drafts ("Add the sdlc orchestrator commands for configuration, gates, claims and locks in place of
  the state script"; "Add the sdlc orchestrator commands for per-item facts, pauses and validate in place of the state script"; "Add
  the sdlc orchestrator commands for scope requests, amendment requests and merge-as-is in place of the state script"; "Add the sdlc
  orchestrator primary-gates commands in place of the state script"; "Add the sdlc orchestrator commands for the filing target, the
  steward and stability improver state and request decisions in place of the state script"), so that every subcommand name the guard
  matches is settled, and "Add the sdlc orchestrator command group with usage and agents, on the orchestrator library moved into the
  package" (the configuration resolution as package code). The measurement step has no dependency and may run first.
- Followed by "Add sdlc launch in place of scripts/launch.mjs" (the suffixed-copy rewrite of the `--agent` value).
- In-flight and related: WI-0220 and WI-0221 (running the bound version's agents, guard and skill in orchestrator sessions) decide how
  an agent definition locates the sdlc root; WI-0295 (development mode of the sdlc repository); and the open guard fixes (WI-0102,
  WI-0199, WI-0240, WI-0249, WI-0253, WI-0271 and drafts about the guard's command splitter and its quote handling). The port carries
  the guard as it is when this work item starts, and does not change any rule those items change.

## Scope limits

- No new guard rule and no relaxed rule: behavior for every role is unchanged. If the measurement fails the threshold, nothing is
  moved.
- The agent definitions' non-hook text and the state-script drafts' work do not change here.
- No `sdlc-dev` command, no change to Claude Code's hook mechanism, and no filing, approval or planning of any work item.

## Review findings of 2026-12-29 (master 41b391710)

This request was written on 2026-12-04 (draft key `WI-0292-implementer-orchestrator-guard`). A review against master on 2026-12-29 reported
the points below. They are leads for the planner, who checks each against master: they were not all checked a second time.
"Line" followed by a number refers to the draft as written.

### Shared with other migrations

no other draft migrates the guard. Its step 4 (line 47-51: "It must recognise `sdlc orchestrator <subcommand>`
  and `node <sdlc>/bin/cli.js orchestrator <subcommand>` for the same subcommands, and both forms while the state script and
  the command both exist") repeats what four state-script drafts each do first (state-core line 59-61; item-facts line 61-63;
  requests line 56-59; filing line 59-63). Same rules, edited in five work items.

### No longer true, or changed, on master

- Line 19-20: "the rules of eleven roles (`read-only`, `dispatcher`, ..., `request-acceptor`)". Master
    `.claude/hooks/sdlc-agent-guard.mjs:85` has twelve: the list includes `'rebaser'`.
  - Line 55: "each of the twelve agent definitions that registers it". Master: 13 definitions register it, including
    `sdlc-rebaser.md` (`... sdlc-agent-guard.mjs" rebaser --agent sdlc-rebaser`).
  - Line 21: "it imports `resolveConfiguration` and `sdlcHome` from `sdlc-configuration.mjs`". Master `:82`: "import {
    loadDefaults, mergeConfigurations, resolveConfiguration, sdlcHome as configuredSdlcHome } from
    '../scripts/sdlc-configuration.mjs';".
  - Line 44-46 lists the rules to keep; master has added at least a gate-run role rule (`:1644`
    `const GATE_RUN_ROLES = new Set(['implementer', 'reviewer', 'integrator']);`) after 9 commits since 2026-12-05 (latest
    WI-0327 "refuse direct test runs outside STATE gate-run", 2026-12-23). Full rule diff: not verified.
  - Line 83-85: statuses on master: WI-0220, WI-0221 request only; WI-0295, WI-0102, WI-0199, WI-0249, WI-0253 complete;
    WI-0240 active; WI-0271 planned.
  - Still true: `STATE_SCRIPT` (`:99`), `endsWith(STATE_SCRIPT)` (`:319`, `:1211`, `:1314`), `basename(word) === STATE_SCRIPT`
    (`:1233`), `bin/cli.js` recognised (`:319`).

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
