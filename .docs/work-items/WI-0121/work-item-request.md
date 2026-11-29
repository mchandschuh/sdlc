# Define the trace-marker rule for existing tests a work item re-pins

## Observed need

Found in the WI-0072 review (round 1, findings WI-0072-30000000_FIND-001 and FIND-004). The implementer
definition (.claude/agents/sdlc-implementer.md, "Test cases and trace markers") and the reviewer trace gate
say every test a work item adds or modifies carries exactly one `SDLC-TEST-CASE` marker naming a test case of
this work item's strategy, with that id in its title. WI-0072 changed the byte format that `work-item new`
writes, so it had to re-pin the expected bytes in seven existing tests that belong to earlier work items
(six in tests/work-item-new.test.ts, one usage string in tests/cli-parse-failure.test.ts). Four of them
already carry a marker of another work item (WI-0054, WI-0058), so the rule cannot be met without a second
marker, which the same rule forbids; three carry none, and the review treated them as a high trace finding.
The plan of WI-0072 explicitly allowed the re-pins but assigned them no test cases, and the strategy review did
not flag it. Precedent is inconsistent: the WI-0068 review accepted a modified test that kept another work
item's marker.

## Required behavior

The implementer definition, the reviewer definition's trace gate, and SKILL.md section 6 state one rule for an
existing test whose expectations a work item changes because the behavior it pins changed: whether it keeps an
existing marker of another work item, needs a test case of the changing work item, or both, and how a planner
should plan such re-pins in the test strategy. The rule is consistent with the pre-commit testCase hook (one
marker per test case, one test case per marker).
