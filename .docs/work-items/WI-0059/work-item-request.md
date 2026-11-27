# Enforce test-case trace markers in the pre-commit hook

## Details

Wire `sdlc hook precommit testCase` (WI-0047 discovery, WI-0048 correlation) into the real pre-commit hook
dispatch in scripts/git_hooks.mjs so every commit deterministically proves that test cases are correctly and
completely referenced in code, and no test case can be skipped.

The check must run when either of these is staged:
1. Source or test changes that add, modify, or delete `// SDLC-TEST-CASE: <id>` trace markers: every marker
   must resolve to exactly one defined test case in a test-strategy task, and markers must not be duplicated.
2. A task record that references test cases and transitions lifecycle status (for example an implementation
   task moving to implemented or complete): every test case in the referenced test-strategy
   minimumRequiredTestCaseRefs must have exactly one matching trace marker in source, so required test cases
   cannot be skipped.

A failing check blocks the commit with findings and remediation. Define how historical work items whose
test-case references predate test-strategy tasks are treated so they do not block unrelated commits.
