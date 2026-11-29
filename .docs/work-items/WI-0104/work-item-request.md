# BUG: git-hooks tests time out under concurrent agent load

## Observed need

The full test suite fails intermittently on fixed test timeouts in tests/git-hooks.test.ts when the host is
under the load that concurrent sdlc agents produce, so a reviewer's or implementer's suite run fails in a file
the work item under review did not change.

Found in the WI-0069 review (round 1, finding WI-0069-30000000_FIND-004), on branch
WI-0069-non-executable-marker-removal at 6eaa876, which does not change tests/git-hooks.test.ts or scripts/:

- Full suite run 1 (`npx vitest run --reporter=json`; one-minute load average 48 measured right after): 427 tests, 425 passed,
  1 failed, 1 skipped. The failure was
  `unified Git hook dispatcher exercises work-item start and task-processing branch enforcement through
  installed hooks`: `Test timed out in 15000ms`.
- `npx vitest run tests/git-hooks.test.ts` immediately after (still under that load): 22 tests, 21 passed,
  1 failed, a different test this time:
  `unified Git hook dispatcher routes supported hooks and rejects unknown hook names`:
  `Test timed out in 5000ms` (the vitest default; the test sets no timeout).
- Full suite run 2 a few minutes later (one-minute load average 27 to 29): 427 tests, 426 passed, 0 failed, 1 skipped.

The WI-0063 review (WI-0063-30000000_FIND-001) also recorded one unidentified `npm run test` failure that
did not reproduce. Both tests spawn many git and node processes and sit near their time limits when the CPU
is shared with other agents' suites.

## Required behavior

The tests in tests/git-hooks.test.ts pass under the concurrent load that the sdlc agent orchestrator
produces, and a test that runs out of time still fails visibly rather than being skipped or retried silently.
Establish which tests in that file are close to their limit (for example by timing them under load) and give
them time limits that fit their process count, or reduce their process count, without weakening any
assertion.

## Scope limits

Only tests/git-hooks.test.ts and, if needed, vitest.config.ts. No change to scripts/, to src/, or to the
assertions of any test. No retries.
