---
title: Keep two work items that add or reword a command of one group from conflicting on the group's golden help file
priority: low
authoredBy: sdlc-stability-improver WI-0261
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of the work items
completed up to 2026-12-02 (WI-0171, WI-0261 and 17 others). Sources: the orchestrator event log, the reports
of the integrators the dispatcher session of 2026-12-01T20:00:07Z started, and the history of
`tests/fixtures/cli-help/`. All times are UTC.

A rebase that stops on a conflict costs a re-review: one more integrator run, a reviewer run, and a second
integrator run. 10 of the 19 work items of this review needed one, 11 times in all. WI-0203 and WI-0277 (both
complete) took the largest cause away: tests of agent definitions, of the dispatch scripts and of the command
characterization rows now sit in a file per work item or per command. The golden help files of a command
group and of the root were left as they are, one hand-aligned file each:

- `tests/fixtures/cli-help/work-item.txt` lists every `sdlc work-item` command in one aligned table. A new
  command with a longer name changes the column of every row; a reworded summary changes its row and the rows
  it wraps into.
- Ten work items changed that file or `root.txt` between 2026-11-28 and 2026-12-02 (WI-0060, WI-0101,
  WI-0135, WI-0143, WI-0165, WI-0171, WI-0205, WI-0259, WI-0261, WI-0263).

Conflicts in this review:

| Work item | Rebase | Conflict | Cost |
| --- | --- | --- | --- |
| WI-0171 | 2026-12-02T15:17:23 to 15:19:48 | `tests/fixtures/cli-help/work-item.txt`, with `tests/agent-definitions.test.ts` and `tests/work-item-dependencies.test.ts` | re-review 15:19:54 to 15:22:55, second integrator run 15:23:15 to 15:25:29 |
| WI-0261, second rebase | 2026-12-02T15:30:34 to 15:32:49 | `tests/fixtures/cli-help/work-item.txt` only: "Master added the `update-dependents` row, which widened the column layout. This work item changes the `new edit` description." | re-review 15:32:54 to 15:36:46, third integrator run 15:37:05 to 15:38:52: 8 minutes and three full-suite runs for one reworded row |

WI-0205's rebase (15:46:46) also stopped in `src/cli/help.ts` and `tests/cli-help.test.ts`, where a new
command group is registered, next to the one-time move of its rows into WI-0277's layout.

It will recur. WI-0139 (active) owns `tests/fixtures/cli-help/work-item.txt`; WI-0119 (active) was granted it
by a scope request on 2026-12-01T19:55:54, which recorded the overlap with WI-0139 and WI-0171; WI-0216 and
WI-0217 (planned) own `root.txt`; and three written requests add commands to existing groups (WI-0206,
WI-0264, WI-0266).

Nearest existing work, none of which removes the shared file: WI-0203 and WI-0277 (complete; per-work-item
test files and per-command fixture files), WI-0274 (active; a merge train of work items that do not conflict)
and WI-0275 (written; keeping waiting branches rebased, with an agent for conflicts).

## Required behavior

- A work item that adds a command to a group, or changes the summary of one command, changes no line of a
  test fixture that another work item changes when it adds another command to the same group or changes
  another command's summary. The same holds for adding a group to the root help.
- The help that `sdlc <group> --help` and `sdlc --help` print does not change, and the check of that help
  stays as strict as the golden comparison is today: every command of the group is listed once, in order,
  with its current summary, aligned and wrapped within 120 columns, and a command without its entry, or an
  entry without its command, fails the coverage guard of `tests/cli-help.test.ts`.
- How the expected group and root help are stored or derived (for example from each command's own
  contribution file and help metadata) is the plan's decision.
- SKILL.md section 2, "Command help standard", says where a new command's group entry goes.

## Scope limits

- No change to the help layout, to `src/cli/help.ts` rendering, or to any command's help text.
- The golden help file of each single command (`tests/fixtures/cli-help/<group>-<command>.txt`) stays.
- The command table of SKILL.md is not part of this work item: it was a shared file in these rebases, not a
  conflicting one.
- The re-review rule for a rebase that stopped on a conflict does not change.
