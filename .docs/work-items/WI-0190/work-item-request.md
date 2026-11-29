---
title: Define the trace rule for changing a test that carries another work item's marker
priority: medium
---

## Observed need

Found in the WI-0121 review (round 1, finding WI-0121-30000000_FIND-002). WI-0121 states the trace rule for
re-pinning an existing test (changing only its expected values): no marker, no test case, the test keeps its
markers and title. It also says that any other change to a re-pinned test is a modification under the general
one-marker rule, which requires a marker of the changing work item's test case directly above the test, with
that id in its title. When the modified test already carries another work item's marker, the agent
definitions (.claude/agents/sdlc-implementer.md `Test cases and trace markers`, the `Trace gate` of
.claude/agents/sdlc-reviewer.md) and SKILL.md section 6 do not say how to meet that rule: only one marker line
sits directly above a test, the pre-commit testCase hook allows one marker per test case, and the rule forbids
renaming the other work item's title.

The case is not hypothetical:
- WI-0170 (commit 9fde9d7 on master) removed one assertion from, and changed another in, the WI-0147 test
  `WI-0147-10000000_TC-STEWARD-RECORD-DEFINITION` in tests/agent-definitions.test.ts, which keeps its WI-0147
  marker; WI-0170 proved its behavior with a new marked test instead. Under the WI-0121 wording, removing an
  assertion is "any other change", so a reviewer could read it as a modification that needs a WI-0170 marker
  that cannot be placed.
- The WI-0121 implementation result records this as a limitation ("splitting the test is the evident
  remedy"), and the WI-0084 implementation recorded the same limitation for pinned-list tests.
- The WI-0121 request cites the WI-0068 review, which accepted a modified test that kept another work item's
  marker.

## Required behavior

The implementer definition, the reviewer definition's trace gate, and SKILL.md section 6 state one rule for a
change to an existing test that carries another work item's marker and that is more than a re-pin or a
pinned-list entry (for example removing or adding an assertion): whether the changing work item splits the
test, adds a separate marked test of its own and leaves the existing test's marker, or something else, and how
a planner plans it. The rule stays consistent with the pre-commit testCase hook (one marker per test case, one
test case per marker) without a hook change, or names the hook change it needs.

## Scope limits

- Do not change the re-pin rule or the pinned-list rule, apart from cross-references to the new rule.
- Do not re-trace tests that earlier work items already changed (WI-0068, WI-0170).
- Hook or CLI changes only if the chosen rule cannot be met without them.
