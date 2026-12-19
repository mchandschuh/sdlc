---
title: Report the agent runs, rounds and waits of a work item that produced no progress, and the state of the main checkout that holds integrations
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-05 "Loops and stalls that nothing counts" and the part of FM-08 "Concurrent
writers on shared state" that is an uncommitted change in the shared main checkout.

The orchestrator stops an agent that fails the same precondition twice (`.claude/agents/sdlc-claude-entry.md`, dispatch
cycle rule 4) and detects stale claims and stale locks (`stale-claim`, `stale-lock` entries of
`.claude/scripts/sdlc-dispatch-preview.mjs`). Nothing counts runs that end without any new work, a work item's time in
one stage, a silent dispatcher, or the state of the checkout that every integration needs. Evidence from
`.docs/process-reviews/2026-11-29.md`:

- Issue "WI-0165 had three re-reviews, none after a conflict and none with a finding": 3 re-reviews, 44,575 output tokens
  and 686 seconds of reviewer time; the same file's issue "One integrator slot serves 42 waiting landings, and re-reviews
  go stale in its queue" counts 14 work items with repeated re-reviews in the whole log.
- Issue "llm: ten planners were started for requests that build on each other, and the session was ended after 106
  seconds": 16 runs, 10 cut off, no plan committed.
- Issues "The dispatcher recorded nothing for 3.4 minutes with no question open" (an integrator slot stood empty for 172
  seconds with 7 work items in `integrate`) and its recurrence "The dispatcher stopped for 8 minutes with 12 messages
  queued": nothing in sdlc reported either; they were found by reading the log.
- Issues "The steward's uncommitted record stopped the integrator twice" and "The steward's uncommitted record stopped an
  integrator (third occurrence)": integrators end on the precondition "no modified tracked files" of the main checkout;
  the classification reads committed trees only and does not show the checkout's state.

## Required behavior

- An orchestrator state command (the plan chooses the name, for example `STATE progress [--work-item <ID>] [--json]`)
  reads the repository's event log, its claims and locks, and Git, changes nothing, and reports findings of these kinds,
  each with the work item or the event it concerns, the evidence (event times, commits) and the threshold it crossed:
  - `runs-without-progress`: at least N consecutive agent runs of the same role and stage on one work item, each of which
    ended without a new commit on the work item's context or planning branch between its claim and its release;
  - `repeated-rereviews`: the number of re-review events of a work item since its last review commit, and how many of the
    reviews that followed them recorded a finding;
  - `stage-age`: a work item that has been in its current classification stage longer than T without a commit;
  - `event-gap`: an interval longer than G with no event in the log while an agent had ended or a start entry was
    available, with the two events that bound it;
  - `main-checkout`: the main checkout is not on the primary branch, has modified tracked files (the first lines of
    `git status --porcelain`), or a lock is held by a holder that is gone.
- N, T and G are options of the command with defaults chosen by the plan, and the report states the values it used. The
  exit status is 0 without findings and 1 with any; `--json` has a response schema.
- The sdlc-steward definition runs it in each process review and records its findings, so the counts that process reviews
  now compute by hand come from one command.

## Scope limits

- A report only. It starts, stops and flags nothing, changes no cap, and does not change the dispatcher's rule 4,
  `stewardEvery`, the classification, the claims, or the format of the event log; where the log lacks a field the
  report needs, the plan names the field and the report says "unknown" for it.
- WI-0175 (flagging the steward and the stability improver after repeated failures) and WI-0241 (a planner that records
  a planning wait) stay as they are; this report is read, and a later request may let the dispatcher act on it. Wiring it
  into the dispatcher or a hook is the later request, draft key `WI-0168-implementer-wire-reliability-checks`.
- It does not measure cost or token use (WI-0239 designs the agent metrics) and does not resume interrupted runs.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
