---
title: Work items that each add a test to tests/agent-definitions.test.ts conflict by position on rebase
priority: medium
---

## Observed need

Repository: sdlc. Sources: the orchestrator event log (`.git/sdlc-orchestrator/events.jsonl`), the integrator
reports of 2026-11-29 and the context branches as they were at master f701e82 (19:53 UTC), read by the process
review of that date (eleventh review). All times are UTC.

`tests/agent-definitions.test.ts` (860 lines, 43 tests) has three `describe` blocks: `sdlc agent definitions`,
`sdlc agent guard` and `scratch directory ignore rule`. A work item that changes an agent definition or the
agent guard adds its test at the end of one of the first two blocks. Two such work items therefore insert at
the same line. Neither changes a line of the other's test, and the second one to land still stops on a rebase
conflict, which costs a re-review.

- Conflicts of this kind, each resolved by keeping both tests and each followed by a re-review: WI-0109 at
  18:38:24 (against WI-0147's test), WI-0109 at 18:51:30 (against WI-0141's eight tests), WI-0170 at 19:11:12
  (against WI-0141's tests; the integrator's report: both were added after the same test, "neither changes the
  other's lines"), and WI-0109 a third time at 19:43 (against WI-0170's test, in a session the user ran).
- 12 of the 62 `rereview` events in the log name this file. Only `SKILL.md` is named more often (31).
- At f701e82, 14 context branches change the file: WI-0098, WI-0099, WI-0102, WI-0108, WI-0110, WI-0114,
  WI-0121, WI-0122, WI-0124, WI-0126, WI-0127, WI-0128, WI-0165 and WI-0180. In 10 of them a hunk inserts
  directly before the closing line of a `describe` block or at the end of the file (`git diff -U0` against
  each merge base): six at the end of `sdlc agent definitions` (WI-0099, WI-0108, WI-0110, WI-0121, WI-0124,
  WI-0180), four at the end of `sdlc agent guard` (WI-0102, WI-0110, WI-0114, WI-0126), one at the end of the
  file (WI-0098).
- `git merge-tree --write-tree master <branch>` at f701e82 already reports a conflict in this file for five of
  them (WI-0099, WI-0108, WI-0110, WI-0121, WI-0124). Each of the others that inserts at the end of a block
  will conflict as soon as another one lands.
- WI-0122 (accepted, not merged) removes the re-review after a rebase without a conflict. These rebases stop
  on a conflict, so each still costs a re-review after WI-0122: in the eleventh review's window a re-review ran
  3 to 14 minutes and used 16,000 to 38,000 output tokens, plus a second run of the one integrator.

The planning rules lead there: a plan follows the test file of the closest completed work item (SKILL.md,
section 3.3), and `.claude/agents/sdlc-planner.md` names `tests/agent-definitions.test.ts` as the file a work
item owns when it adds or removes a command.

## Required behavior

- Two work items that each add a test about an agent definition or the agent guard, and change no line of each
  other's tests, rebase onto each other without a conflict in a test file.
- The existing tests keep their ids, markers, titles and assertions, and `sdlc work-item trace` reports for the
  completed work items whose markers are in the file what it reports today.
- The plan says how this change itself lands without a conflict against every open branch that changes the
  file (14 when this was filed). Leaving the existing tests where they are and giving new tests another place
  is one way; the planner decides.
- Wherever SKILL.md and the agent definitions say where a test about a definition or the guard goes, they state
  the new rule, so the next plan does not return to the shared insertion point.

## Scope limits

- Test layout and the guidance that names it. No assertion is weakened or removed, and no agent definition
  changes its rules.
- Not `SKILL.md`: its shared sections are a separate question, and WI-0122 covers its rebases without a
  conflict.
- Not the pinned-list tests (WI-0084) and not the trace rule for a test that carries another work item's
  marker (WI-0190).
