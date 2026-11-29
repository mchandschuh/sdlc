# BUG: cli and claude-entry-dispatch tests time out under concurrent agent load

## Observed need

The full test suite fails intermittently on the vitest default 5000 ms test timeout in tests/cli.test.ts and
tests/claude-entry-dispatch.test.ts when the host is under the load that concurrent sdlc agents produce, so a
reviewer's suite run fails in files the work item under review did not change. WI-0104 covers the same
pattern but limits its scope to tests/git-hooks.test.ts.

Found in the WI-0050 re-review (round 2, finding WI-0050-30000000_FIND-011), on branch
WI-0050-remove-collection-list at 4ad11f4, which does not change either file's failing test:

- Full suite run 1 (`npx vitest run --reporter=json`, one-minute load average about 20): 451 tests, 449
  passed, 1 failed, 1 skipped. The failure was tests/cli.test.ts
  `reports pending references in work-item validation without failing it`
  (marker WI-0013-05000000_TC-VALIDATE-PENDING-TARGETS): `Test timed out in 5000ms` after 5008 ms. The file
  alone right after passed 95 of 95, that test in 2989 ms.
- Full suite run 2 (load average 19 rising to 36): 451 tests, 448 passed, 2 failed, 1 skipped:
  tests/claude-entry-dispatch.test.ts
  `refuses the whole request when any path fails a deterministic check, and records nothing`
  (`Test timed out in 5000ms`, 5140 ms) and the tests/git-hooks.test.ts test WI-0104 already names.
- tests/claude-entry-dispatch.test.ts and tests/git-hooks.test.ts alone at load average 26: the same
  claude-entry-dispatch test timed out again (5049 ms). With `--testTimeout=60000` both files passed 36 of 36;
  the claude-entry-dispatch test took 3716 ms.
- Full suite run 3 and `yarn test` a few minutes later (load average 14 to 18): 451 tests, 450 passed, 0
  failed, 1 skipped.

Earlier WI-0050 rounds recorded the same 5000 ms timeout in the claude-entry-dispatch scope-request test
(the round-2 implementer's first run) and five failing implementer runs at load average 35 to 64.

## Required behavior

The tests in tests/cli.test.ts and tests/claude-entry-dispatch.test.ts that spawn processes or run whole CLI
validations pass under the concurrent load that the sdlc agent orchestrator produces, and a test that runs
out of time still fails visibly rather than being skipped or retried silently. Establish which tests in those
files run close to their limit (for example by timing them under load) and give them time limits that fit
their work, or reduce their work, without weakening any assertion. Coordinate with WI-0104 so that both use
the same approach.

## Scope limits

Only tests/cli.test.ts, tests/claude-entry-dispatch.test.ts, and, if needed, vitest.config.ts. No change to
src/, to scripts/, or to the assertions of any test. No retries.
