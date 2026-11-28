# BUG: REQUIRED_MARKER_REMOVED ignores non-executable test cases

## Observed need

The pre-commit trace check (`sdlc hook precommit testCase`, src/core/test-case-correlation.ts) blocks a
commit that deletes the only marker of a minimum required test case with `REQUIRED_MARKER_REMOVED`,
whatever that case's `procedure.executionMode` is. The transition rule in the same module
(`REQUIRED_MARKER_MISSING`) only demands a marker for `executable` cases, and SKILL.md section 6 says cases
proven by a command run, inspection, or manual step use `operational`, `inspection`, or `manual` and need
no marker. The two rules disagree once a marker has been committed.

Found in the WI-0042 review (round 1, finding WI-0042-30000000_FIND-001). WI-0042's strategy typed
TC-QUALITY-GATES as `executable`, so its implementer added a marked test that does not run the gates. The
correction is to retype the case as `operational` and record the gate runs in the implementation result's
verification.tests. Reproduced in a temporary copy of commit aac0e8f: with the case changed to
`executionMode: operational`, the marked test and its testImplementations entry deleted, and all three
files staged, the hook exited 1 with
`finding REQUIRED_MARKER_REMOVED WI-0042-10000000_TC-QUALITY-GATES tests/work-item-list-filter.test.ts:350`.
The only route the hook accepts today is renaming the test-case identifier in the same commit. WI-0056
and WI-0058 on master carry the same pattern, so the same correction is blocked for them.

## Required behavior

Deleting the only marker of a minimum required test case is accepted when the staged strategy defines that
case with a non-executable `procedure.executionMode` (`operational`, `inspection`, `manual`, or `provider`).
It stays blocked when the staged case is `executable`. The finding's remediation text names both options:
restore the marker, or reclassify or remove the case in the same commit. SKILL.md section 6 describes the
rule as implemented.

## Scope limits

Only the `REQUIRED_MARKER_REMOVED` rule and its guidance. No change to the other findings, to the hook
dispatcher trigger, to any schema, or to existing work-item records. Retyping the WI-0056 and WI-0058 cases
is not part of this request. Tests use temporary repositories, never the repository's own .docs/work-items
data.
