---
title: Define which decisions agents take themselves with a recorded default and which they ask the user
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-06 "The operator as the bottleneck", which threatens the need for human
operator input and the resiliency of the system.

Work in progress makes a question stop holding other work (WI-0161, WI-0173, WI-0252, and the human-questions inbox of
WI-0205 and WI-0206). Nothing says which decisions an agent may take itself, so a precondition that fails twice for the same work
item and stage is flagged `needs-user` (`.claude/agents/sdlc-claude-entry.md`, dispatch cycle rule 4) whatever it is about. Evidence:

- `.docs/process-reviews/2026-11-29.md`, issue "Questions held the dispatcher for 47 % of the window" (9 questions, 7 of
  them new in that window); the same issue recurs in several reviews of that file and in `2026-11-30.md` and `2026-12-01.md`.
- WI-0214's request: three work items waited for the user on a decision that is narrow and plainly right. WI-0044 asked
  whether TC-QUALITY-GATES, an executable minimum-required case that is really a gate run, may be reclassified to
  operational; WI-0135 asked to reword a criterion to allow fixture additions; WI-0140 met a file list that predated a
  later merge. WI-0214 adds a mechanism to ask an independent agent for such an amendment; it does not say which
  decisions need the user at all.
- `.docs/process-reviews/2026-12-01.md`, issue "Work that waited met rules that landed while it waited": WI-0154 and WI-0194
  were flagged after their implementers wrote drafts, because the plan said to file requests; each such flag cost the
  user a question.
- Published research on human oversight of automation points both ways: an operator who is asked about everything stops
  reading (Parasuraman and Manzey, "Complacency and Bias in Human Use of Automation", Human Factors 52(3), 2010) and one
  who is asked only about what the automation cannot do is left the hardest part (Bainbridge, "Ironies of Automation",
  Automatica 19(6), 1983). The policy has to say where the line is.

## Required behavior

- A committed document (for example `.docs/operator-decision-policy.md`) defines two classes of decision.
  - **Decide and record**: reversible, inside the work item's scope, requirements and non-goals, and covered by a stated
    default. The agent decides, applies the default, and records the decision in the `Decisions` section of its commit
    (or the limitations of its task result) as the choice, the default applied and the reason.
  - **Ask**: every other decision. At least: a change of scope, requirement or non-goal; anything irreversible or
    affecting shared state without a rule that covers it; publication; merging past a failed gate or a review-round
    limit; a change of the repository's vision or guidelines; and anything matching an escalation area the owner
    declares (WI-0272), which always wins over a default.
- The document assigns a class, and for each "decide and record" a default, to the recurring decisions that the process
  reviews of the last windows record as questions. The plan reads `.docs/process-reviews/` and the closed
  human-questions entries and lists the ones it classified, with the evidence for each; it classifies none that it
  cannot find evidence for.
- The planner, implementer, reviewer and integrator definitions, and the dispatcher's definition
  (`.claude/agents/sdlc-claude-entry.md`), point to the document, tell the agent to record a decision it takes under
  "decide and record", and to ask for every other decision.
- The steward's process review counts, per window, the questions by class and the decisions recorded, so that the effect
  on the need for operator input can be read from the next reviews.

## Scope limits

- A policy and definitions only. It adds no command, schema, hook or gate; where an agent definition is pinned by a test,
  that test changes with it.
- It does not change the human-questions plumbing (WI-0205, WI-0206, WI-0252, WI-0161, WI-0173), the amendment
  mechanisms (WI-0214, WI-0259), or any existing gate; it never lets an agent decide what an existing rule reserves for
  the user, and the user can change the policy at any time.
- It does not decide any question for the user; each default is the user's to approve when this request is planned and
  reviewed.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
