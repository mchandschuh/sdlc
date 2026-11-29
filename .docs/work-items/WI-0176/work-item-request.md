---
title: "BUG: work-item next exits 1 without printing its findings in human output"
priority: low
---

## Observed need

Without `--json`, `sdlc work-item next` never prints the `findings` of its report, but it exits 1 when there
are any (`src/cli/commands/work-item/next.command.ts`: the handler prints the skipped lines and one result
line, then returns `report.findings.length === 0 ? 0 : 1`). The reader gets an error exit with no reason, and
the result line can be wrong.

- Reproduced by the process review of 2026-11-29 (ninth review) with the build of master 9df8f81: in a
  repository whose only work item has a `work-item.json` that is not valid JSON, `sdlc work-item next` prints
  `No incomplete work item found.` and exits 1. `--json` shows the cause in `findings`
  (`Expected double-quoted property name in JSON ...`). The work item is incomplete; the line says there is
  none.
- Found in the round 1 review of WI-0142 (review record at da15fa5 on branch `WI-0142-global-depends-on`,
  finding WI-0142-30000000_FIND-002, and the limitation the implementer recorded). With WI-0142, a lone
  non-complete work item whose `dependsOn` has an entry that `next` cannot evaluate gives the same line and
  exit 1. The reviewer could not file the request: `work-item new` refused from the worktree because master is
  checked out in another worktree, and the run from the main checkout was denied by the session's permission
  classifier (event log, 2026-11-29T18:11:23Z: "FIND-002 request not filed").

Occurrences: 1 review finding and 1 reproduction. WI-0139 (help text of `work-item next`) and WI-0152 (a new
`next` contract for dependencies in other repositories) do not cover the human output of findings.

## Required behavior

- Without `--json`, `work-item next` prints every entry of `findings`, one per line, on stderr. The stdout
  lines and the exit codes stay as they are.
- When a finding is the reason that no work item was selected, the result line does not say
  `No incomplete work item found.`; it says that no work item could be selected because of the findings.
- The help of `work-item next` states that findings are printed on stderr in human output.
- `--json` output is unchanged.

## Scope limits

No change to the selection rules, the priority order, the `sdlc-cli-work-item-next` response schemas, or the
blocker lines for skipped work items. No change to `work-item dispatch` or `task next`. The WI-0142 interim
finding for a dependency in another repository is replaced by WI-0152, not by this work item.
