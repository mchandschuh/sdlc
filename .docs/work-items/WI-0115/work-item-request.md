# Name the failing child tests when the hostile Git configuration guard fails

## Observed need

Found in the WI-0068 review (task WI-0068-30000000, round 1, finding WI-0068-30000000_FIND-002), on branch
WI-0068-test-git-config-isolation at 05984d8.

The new guard test WI-0068-10000000_TC-HOSTILE-GUARD in tests/git-config-isolation.test.ts starts a child
`vitest run --reporter=json --outputFile=<temporary file>` and asserts `expect(run.code, run.output).toBe(0)`. With
the JSON reporter, the child's stdout and stderr contain only the line `JSON report written to <file>`, and the
test's `afterAll` removes the temporary directory that holds the report. When the child run fails, the parent
failure therefore names no failing child test and no error.

- In a reviewer full-suite run on 05984d8 (`node node_modules/vitest/vitest.mjs run --reporter=json`, load average
  16.8 rising to 22.7), the guard failed after 30.4 s with only
  `AssertionError: JSON report written to /tmp/sdlc-git-config-isolation-yAHnBM/guard-report.json : expected 1 to
  be +0`. The report was already deleted, so the cause (a hostile Git error, a child test timeout, or the host's
  /tmp running out of inodes, which happened later in the same session) could not be established.
- The same child command run by hand with the report kept showed each cause explicitly, for example
  `ENOSPC: no space left on device` in tests/work-item-dependencies.test.ts.

## Required behavior

When the TC-HOSTILE-GUARD child run exits non-zero, the guard's failure message names every failed child test file
and test with the first line of its failure message, read from the child's JSON report before it is removed (or
the child also writes a human-readable reporter to its output). A passing run keeps its current assertions and
output. No assertion of the guard is weakened, and the child run's files, flags, and environment stay the same.

## Scope limits

Only tests/git-config-isolation.test.ts. No change to src/, scripts/, vitest.config.ts, or the setup module
tests/support/git-config-isolation.ts.
