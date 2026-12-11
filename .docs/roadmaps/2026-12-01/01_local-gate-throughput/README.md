# Phase 01: local gate throughput

## Milestone

Two full-suite gate runs at once fit the CPUs of the machine they run on. Together with the waiting request draft
on the concurrent-subagent limit (see "Before filing"), the free local measures of option E in
`.docs/infrastructure/remote-agent-execution.md` that have no work item yet are then in place.

## Purpose

`.docs/infrastructure/remote-agent-execution.md` (WI-0250) measured one dispatcher session and found throughput
limited by the integrator slot and the implementer cap, with CPU behind the first: at the session's caps the
integrator's suite runs took 42 to 277 s against 33 to 36 s at low load, and two of its suite runs failed without
reproducing (sections 1.2 and 1.7). Its preferred option, "as input to your decision, not a decision", is to start
with option E, local tuning, because it costs nothing (section 5). One of E's levers has no work item and no request
draft: bounding the workers of one suite run. vitest starts one worker less than the CPU count, 17 on that machine,
so the two runs that `gateConcurrency` 2 allows start up to 34 (section 1.5). This phase comes first because it is
small and relieves every later phase's gates.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [0101](0101-work-item-request.md) | Bound the test workers of one suite run so concurrent gate runs fit the CPUs | medium | Nothing. | |

## Before filing

- WI-0108 (complete) limits how many suite runs agents execute at once (`gateConcurrency`); WI-0228 (written) and
  WI-0247 (written) bring `primary-gates` and the steward's suite run under it; WI-0106 (active) and WI-0209
  (planned) fit test time limits under load. None of them bounds the workers of one run. Check that this is still
  so.
- The request draft `WI-0250-steward-start-list-exceeds-subagent-limit.md`, written by the process review of
  2026-12-01 (issue 3, proposal P30) and waiting for approval on 2026-12-01, keeps the dispatch start list within
  the number of agents one session can run at once. It is the follow-up that
  `.docs/infrastructure/remote-agent-execution.md` describes in section 2, fact 8, and it belongs to this phase's
  milestone; it is not proposed again here.
- The request draft `WI-0166-steward-load-measurement-beside-gates.md`, waiting for approval on 2026-12-01, keeps
  deliberate load measurements away from gate runs. It is a different need. `.docs/process-reviews/2026-12-01.md`
  (state item 1) reports that it is one of eight waiting drafts that cannot be filed as they are, because they lack
  the `fromRepository` header line.

## Sources

- `.docs/infrastructure/remote-agent-execution.md`: sections 1.2, 1.5, 1.7, 2 (facts 3 and 8), 3.6 (option E) and 5.
- `.docs/process-reviews/2026-12-01.md`: issue 3 and proposal P30 (the subagent limit), state item 1 (drafts that
  cannot be filed).

## Not proposed

- Keeping claims within the concurrent-subagent limit: covered by the request draft named above.
- Options A (gates on a remote runner), B (agents in cloud sessions or containers), C (one larger machine) and D
  (GitHub Actions): the document leaves the choice to the user, and B and D conflict with the rule that agents do
  not push. A request follows only from the user's choice.
- Raising `gateConcurrency`, lowering the planner, strategy-reviewer and reviewer caps, raising the implementer
  cap, or raising `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`: configuration the user sets (P30).
- Test sharding: the document says it pays only with a second machine.
