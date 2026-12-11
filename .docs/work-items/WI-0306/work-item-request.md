---
title: Have the implementer finish only when sdlc work-item trace exits 0
priority: low
authoredBy: sdlc-reviewer WI-0127
fromRepository: sdlc
---


## Observed need

In the sdlc repository, WI-0127 (round 1 re-review of branch tip 6d265c3f, review commit a43b0931) was sent back
to rework for one reason: `sdlc work-item trace --work-item WI-0127 --json` exited 1 with an
`EXECUTION_NOT_PASSED` gap for the operational case WI-0127-10000000_TC-GATES. In a rework round, the implementer
recorded a failed gate run (WI-0127-20000000_EXEC-004) and later added the passing run as a new entry
(EXEC-005, "Supersedes EXEC-004") instead of replacing it. The trace command's remediation says to record the
passing execution "in place of each non-passed entry". The implementer had run its gates, `STATE validate` and
`sdlc hook precommit testCase`, all clean, and set the task to `implemented`. None of these checks reads
recorded executions.

The `Record` section of .claude/agents/sdlc-implementer.md tells the implementer to read trace data and
"Confirm every test case has exactly one marker before you record". It does not require the trace to be free of
gaps, and it does not say that a superseded failed execution is replaced, not kept. The reviewer's trace gate
treats a non-zero trace as a `high` finding, so the gap costs a full review round.

## Required behavior

- Before the implementer sets the implementation task to `implemented` (in every stage), it runs
  `sdlc work-item trace --work-item <ID>` when the build registers it, and does not finish while the command
  exits non-zero.
- The implementer definition says that when a rerun of a test case passes after a recorded failure, the
  passing run replaces the failed entry in `verification.tests`, and the failure's history is kept in the
  replacing entry's text or in a change entry.
- tests/agent-definitions.test.ts pins both rules.

## Scope limits

- Definition text and its test only; no change to the trace command, its gap rules, the hooks, or the reviewer's
  trace gate.
- Records of work items already merged are not migrated.
