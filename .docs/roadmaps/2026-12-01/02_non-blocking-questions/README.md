# Phase 02: questions that never stop dispatching

## Milestone

No question to the user holds the dispatcher. The dispatcher and the agents ask through the human-questions inbox
and go on; a question holds only the work items it names; and every answer the design lists has an executor: the
dispatcher, the next agent, the integrator (closing a work item), the steward, or, visibly, the user.

## Purpose

Questions that stop all dispatching are the longest-standing issue of the process reviews. Proposal P1 was first made
in `.docs/process-reviews/2026-11-28.md` (issue 5: three stalls, the longest 30 minutes). The reviews of 2026-11-29
count it again in most windows: the ninth review found that questions held the dispatcher for 47 % of its window,
and the tenth 46 %. `.docs/process-reviews/2026-11-30.md` reports 60 minutes behind three questions (issue 3) and, in
its second review, 58 % of the window, most questions now being request-draft approvals (issue 1).
`.docs/process-reviews/2026-12-01.md` gives the comparison (issue 4, P1): without questions the integrator merged 13
work items in 101 minutes; the one question of the relaunch held 16 finished agents for up to 8 minutes.
`.docs/infrastructure/remote-agent-execution.md` found the longest single stall of its measured session, 33 minutes,
to be the dispatcher waiting for an answer, which none of its options changes (sections 1.3 and 5).

`.docs/human-questions-design.md` (WI-0123) designs the remedy, a committed inbox under `.docs/human-questions/`
with an `sdlc question` command family, and splits it into ten proposed work items. Items 1 to 5 are filed or
drafted (see "Before filing"). This phase proposes items 6 to 10, which make the dispatcher and the agents use the
inbox and give each kind of answer its executor.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0201](0201-work-item-request.md) | The dispatcher asks the user through the human-questions inbox instead of AskUserQuestion | high | Design items 2, 3 and 5 (WI-0206 and two drafts) | |
| [0202](0202-work-item-request.md) | Agents ask the user through the human-questions inbox and read the answers in their prompt | medium | Design items 2, 3 and 5 | |
| [0203](0203-work-item-request.md) | Close a work item on the user's answer through a close stage of the integrator | medium | 0202; design item 5; WI-0143 and WI-0135 complete | |
| [0204](0204-work-item-request.md) | Carry out a "merge as is" answer from the human-questions inbox | medium | 0201 | |
| [0205](0205-work-item-request.md) | Steward proposals and enhancement ideas as non-blocking questions in the inbox | low | Design items 2, 3 and 5 | |

## Before filing

The design's items 1 to 5, as they stand on 2026-12-01:

| Design item | Covered by |
| --- | --- |
| 1. Schema and read commands | WI-0205 (planned) |
| 2. Inbox write commands | WI-0206 (written) |
| 3. Agent guard rules for the inbox commands | request draft `WI-0161-steward-question-guard-rules.md`, waiting for approval |
| 4. Hold the work items of an open blocking question | WI-0173 (active); WI-0252 (written) |
| 5. Route answers and turn needs-user conditions into questions | request draft `WI-0161-steward-question-answer-routing.md`, waiting for approval |

`.docs/process-reviews/2026-12-01.md` (state item 1, issue 1) reports that the two drafts for items 3 and 5 cannot
be filed as they are: they were written before WI-0150 made `fromRepository` a required header line. The user can
add the line, or have them written again. Its state item 2 reports that WI-0206 is flagged on a premise that is no
longer true (WI-0205 is planned) and can be returned to planning.

Also check, before filing:

- WI-0161 (written), "Prevent needs-user items from blocking dispatch", and WI-0200 (written), a script to poll the
  questions for the user: either may cover part of request 0201.
- The request draft `WI-0149-steward-draft-approvals-stop-dispatch.md` (waiting for approval, and also one of the
  drafts that cannot be filed as they are): request-draft approvals were most of the questions in the second review
  of 2026-11-30; that draft is about them and is not duplicated here.
- WI-0207 (planned), "Review steward suggestions and create work items", against request 0205.
- WI-0131 (complete) supplies the decision command that request 0204 runs; WI-0143 and WI-0135 (both active) supply
  the `withdraw` and `abandon` commands that request 0203 needs.

## Sources

- `.docs/human-questions-design.md`: "Asking without blocking", "Dispatching", "Answers that require an action",
  "Steward proposals and enhancement ideas", and "Proposed implementation work items", items 6 to 10.
- `.docs/process-reviews/2026-11-28.md`, issue 5 and proposal P1; `.docs/process-reviews/2026-11-29.md`, P1 as
  counted by its reviews; `.docs/process-reviews/2026-11-30.md`, issues 3 and (second review) 1;
  `.docs/process-reviews/2026-12-01.md`, state items 1 and 2, issues 1 and 4.
- `.docs/infrastructure/remote-agent-execution.md`, sections 1.3 and 5.

## Not proposed

- Design items 1 to 5: filed or drafted (above).
- A repository-wide `.sdlc/config.json`: request 0205 adds only the one key the design names.
