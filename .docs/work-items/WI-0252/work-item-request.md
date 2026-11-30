---
title: Hold a work item an open blocking question names ahead of needs-user in the dispatch classification
priority: low
---


## Observed need

In the sdlc repository, WI-0173 (review round 1, branch WI-0173-inbox-blocker-dispatch at 763f323c) made
`classifyRepository` of `.claude/scripts/sdlc-dispatch-preview.mjs` hold the work items an open blocking question
of the human-questions inbox names in `blocks` (`holdForOpenQuestions`). It holds an item only when the item is
in a start-order stage (`if (!START_ORDER.includes(item.stage)) continue;`), as WI-0173's scope and
WI-0173_REQ_001_AC_001 say ("whatever start-order stage it would otherwise have"); its test strategy excluded the
precedence over `needs-user` as a non-goal.

`.docs/human-questions-design.md` (WI-0123) asks for more. Rule 1 of "Dispatching" says: "This takes precedence
over `needs-user`: a flagged or round-limited work item whose question has been asked is `blocked` on that
question, not `needs-user`." Proposed item 4 says the classification lists the items of an open question
"as `blocked` with the question in the reason, ahead of `needs-user`", and names WI-0173 as that item. The
WI-0173 implementation result records the gap in its first limitation: a work item named in `blocks` that is
`needs-user` (or `in-progress`, or already `blocked`) keeps its stage and reason, and the reason does not name the
question.

Once agents and the dispatcher ask through the inbox (WI-0206 and the later items of the design), a flagged or
round-limited work item that already has an open blocking question would still be listed `needs-user`, so the
dispatcher would ask about it again instead of waiting for the recorded question.

## Required behavior

- In the dispatch classification, a work item that an `open` question names in a non-empty `blocks` is listed with
  stage `blocked` and the reason `waiting for the answer to HQ-####: <title>` also when it would otherwise be
  `needs-user`, as rule 1 of "Dispatching" in `.docs/human-questions-design.md` defines.
- Decide, and state in the plan, what a held item that is `in-progress` (a running agent's claim) or already
  `blocked` for another reason reports: the design says the claim "stays as it is".
- Every other rule of WI-0173 stays as it is: non-blocking, answered, resolved and withdrawn questions hold nothing,
  and items no open blocking question names keep their classification.

## Scope limits

- Only the classification's precedence between an open blocking question and `needs-user` (and the stages named
  above). The `ask`, `withdraw` and `carryOut` lists, answered-question routing and the dispatcher definition are
  proposed items 5 to 7 of the design and are not part of this request.
- No inbox format, schema, command or dispatcher-definition change.
- Depends on WI-0173 being complete.
