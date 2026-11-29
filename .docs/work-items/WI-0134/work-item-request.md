---
title: "doc: list work-item dispatch in the SKILL.md command table"
priority: low
---

## Observed need

Repository: sdlc. Source: the re-review of WI-0083 on the rebased tip 326c82d (task WI-0083-30000000, finding
WI-0083-30000000_FIND-005, merged to `master` in dd06319).

SKILL.md section 2, "Current CLI boundary", says "The current command registry exposes these families" and
lists them in the table "Implemented command families". `node ./bin/cli.js work-item --help` on `master`
registers `sdlc work-item dispatch` ("Classify every open work item into the stage that needs an agent
next"), added by WI-0070 (commit ab3c337). The table has no row for it, and SKILL.md does not mention the
command anywhere.

WI-0070 left SKILL.md out of its scope on purpose: its non-goal `other-commands-and-guidance` says that the
SKILL.md guidance for the command belongs with the dispatcher switch. The dispatcher switch is WI-0119, whose
request does not mention SKILL.md, so nothing tracks the missing row.

The reviewer found the gap while checking that the rebased table lists the registered commands, and tried to
file this request at 03:24:23Z on 2026-11-29. The automatic permission check refused `work-item new`, and the
reviewer's draft was removed with the worktree when WI-0083 merged. This is one occurrence; WI-0083 itself was
filed for the same kind of drift between the guide and the command registry (finding WI-0045-30000000_FIND-003).

## Required behavior

The table "Implemented command families" in SKILL.md section 2 has a row for `work-item dispatch`. The row
says what the command does, whether it writes anything, and what it reports, as implemented in
`src/core/work-item-dispatch.ts` and `src/cli/commands/work-item/dispatch.command.ts`.

## Scope limits

SKILL.md only. No change to the command, its response schema, the agent definitions, or the interim dispatch
script. How the dispatcher uses the command is WI-0119's subject; if WI-0119 is planned first and documents
the command in SKILL.md, this request is covered by it and can be closed.
