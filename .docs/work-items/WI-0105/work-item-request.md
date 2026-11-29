# BUG: the git.test temporary-index cleanup test sees other processes' git-index directories

## Observed need

Found in the WI-0051 review (round 2 re-review of branch WI-0051-work-item-new-edit at f86e74a, finding
WI-0051-30000000_FIND-010). WI-0051 does not change tests/git.test.ts.

The test `standalone Git library cleans the temporary index when isolated client setup fails` in
tests/git.test.ts (around line 246) lists `git-index-*` entries in the shared system temp directory
(`os.tmpdir()`) before and after a `commitToBranch` call that fails, and expects no new entry. Any other process
that calls `Git.commitToBranch` at the same time creates and later removes its own `git-index-*` directory
there: other vitest workers of the same suite (tests/work-item-new.test.ts, tests/work-item-new-edit.test.ts,
tests/work-item-start.test.ts) and other agents' suites on the same host. The test then fails although its own
call cleaned up.

Observed in a full `npx vitest run --reporter=json` at f86e74a with a one-minute load average near 45 from
concurrent agent suites:

    AssertionError: expected [ 'git-index-QhtjLP', …(1) ] to deeply equal []
        at tests/git.test.ts:255:19

The next full run passed. The failure depends on timing, not on the code under test.

## Required behavior

The test proves that `commitToBranch` removes the temporary index directory it created when the isolated client
setup fails, without observing directories that other processes create in the shared temp directory. For
example, inject or capture the directory that this call creates and assert that exactly that directory is gone,
or point the temp directory of this call at a directory that only the test owns. The assertion must still fail
when the cleanup in `commitToBranch` is removed.

## Scope limits

Only tests/git.test.ts, and src/git/git.ts only if a test seam is needed to learn the directory. No change to
the behavior of `commitToBranch`, and no retries.
