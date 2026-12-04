---
title: Prepare a started work item's worktree for the gates with a configured, deterministic step
priority: medium
authoredBy: sdlc-stability-improver WI-0134
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of WI-0127, WI-0134,
WI-0139, WI-0164 and WI-0190, all merged on 2026-12-02. Sources: the orchestrator event log and the
implementer transcripts of the dispatcher sessions started on 2026-11-30T18:42:34Z, 2026-12-01T18:00:50Z and
2026-12-01T20:00:07Z. All times are UTC.

`sdlc work-item start` adds a linked worktree for the context branch. The worktree has no `node_modules`
(ignored by `.gitignore`), so no configured gate (`yarn typecheck`, `yarn build`, `yarn test`) can run in it.
No agent definition, no orchestrator setting and no script says how the worktree gets its dependencies; the
word `node_modules` appears in no agent definition. Every implementer finds the gap itself and chooses a way.

The four reviewed work items that were started in this period:

| Work item | What the implementer did |
| --- | --- |
| WI-0134 | Ran the three gates through `STATE gate-run` at 2026-12-02T14:59:41; each exited 127 within 0.2 s (`vitest: not found`). It then ran `yarn install --frozen-lockfile` and ran the gates again. |
| WI-0139 | Four calls from 15:59:30 to 16:00:06 to look at `node_modules` of the main checkout and of other worktrees, then `ln -s /home/michael/src/github/sdlc/node_modules node_modules`. |
| WI-0164 | Three calls from 16:01:09 to 16:01:14 to look at other worktrees, then `yarn install --frozen-lockfile --offline`. |
| WI-0190 | A first test run failed on 2026-12-01T18:20:05 for the missing packages; two calls to look at other worktrees, then a link to the main checkout's `node_modules`. |

How often. In the three sessions, 59 implementer runs ran `work-item start`. 27 of them installed the packages
in the worktree, 22 linked `node_modules` to the main checkout's directory (2 did both), and their Bash calls
name `node_modules` 221 times, 3.7 per run. 8 gate runs exited 127 within 0.2 s because the packages were
missing (WI-0154 three on 2026-12-01T18:08:24, WI-0132 two at 22:16, WI-0134 three). Of the linked worktrees
that exist now, 21 have a `node_modules` directory of their own (94 MB each) and 7 have a link.

The two ways are not equivalent. A worktree linked to the main checkout runs its gates against the main
checkout's packages, also when its branch changes `package.json` or `yarn.lock`, and a package installation
started in it writes into the directory that the main checkout, the orchestrator scripts and every other linked
worktree use. Which of the two a work item gets is the choice of the agent that happened to start it.

The state script already prepares a checkout deterministically for one case: `primary-gates` calls
`prepareCheckout`, which links the temporary checkout of the primary branch tip to the installed
`node_modules`. Work-item worktrees have no such step.

Checked for a duplicate: no work item, request or request draft of the sdlc repository covers the dependencies
of a work item's worktree (WI-0215 is about building sdlc from any directory; the request draft
`WI-0119-implementer-dist-stale-after-merge` is about `dist/` of the main checkout).

## Required behavior

- The orchestrator configuration gets one setting that says how the worktree of a started work item is
  prepared for the gates (for example a list of commands run in the worktree, such as an offline package
  installation from the lockfile). It follows the existing layers and checks of the configuration, and without
  it nothing is prepared, as today.
- A deterministic step of the orchestrator state script carries the setting out for the worktree of a started
  work item, before the first gate runs there, without the agent choosing how. It runs once per worktree, is a
  no-op for a worktree it has prepared, and logs an event with the commands, their duration and their exit
  status. Whether the implementer runs it after `sdlc work-item start` or `STATE gate-run` runs it before the
  first gate is the plan's decision.
- When the preparation fails, no gate runs, and the failure names the command and its exit status, so a
  missing installation is never recorded as a failed gate.
- A work item whose branch changes the dependency manifest or the lockfile runs its gates against the
  dependencies of its own branch, never against another checkout's.
- The sdlc repository's own configuration is not edited by this work item: the request names the setting, and
  the user sets its value.
- The implementer definition names the step, and says that an agent prepares the worktree in no other way.

## Scope limits

- `sdlc work-item start` stays as it is: the CLI knows no package manager.
- `primary-gates` and its `prepareCheckout` are not changed.
- Worktrees that exist when this lands are not migrated; planning worktrees, which run no gate, are not
  prepared.
- No cache or shared store of packages is introduced.
- The rebuild of `dist/` in the main checkout after a merge is the request draft named above, not this work
  item.
