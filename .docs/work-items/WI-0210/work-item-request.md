---
title: Keep a timed-out cli test from moving the working directory of the tests after it
priority: medium
---

## Observed need

Found by WI-0137 (branch WI-0137-test-concurrency-offenders, report
`.docs/work-items/WI-0137/test-concurrency-report.md`, group G3). Full-suite runs (`yarn test`) of commit
c08ba3aa on 2026-11-29, each overlapped by one to six other full-suite runs on the same host, failed two
tests in tests/cli.test.ts that do no slow work. Both passed in both full-suite runs of the same commit that no
other full-suite run overlapped (solo-1 and solo-3):

- tests/cli.test.ts:1524, `discovery commands audits established x-sdlc metadata conventions while allowing
  additional fields` (5 of 18 overlapping runs):
  `Error: ENOENT: no such file or directory, scandir '/tmp/sdlc-task-validation-LsHQez/schemas'`
- tests/cli.test.ts:1545, `discovery commands documents the WI-0038 CLI response schema family and Phase 2
  boundaries` (4 of 18):
  `Error: ENOENT: no such file or directory, open '/tmp/sdlc-task-validation-LsHQez/schemas/sdlc-cli-dependency-linearization/v1/sdlc-cli-dependency-linearization.schema.json'`

They failed only in runs where the test before them, tests/cli.test.ts:1511 `validates one canonical task and
reports structured reference metrics`, had timed out at 5000 ms. The path in the error is that test's fixture
directory.

Cause: `inDirectory` (tests/cli.test.ts:63) calls `process.chdir` into a temporary fixture repository and
changes back only when its callback finishes. When the test times out, vitest starts the next test while the
callback is still running, so the process-wide working directory is still the fixture. The file's `afterEach`
(tests/cli.test.ts:156) then deletes that directory. The next tests resolve the repository's own files
against `process.cwd()` (`join(process.cwd(), 'schemas')`, `join(process.cwd(), relativePath)`), and those
paths point into the deleted fixture. The trigger is the timeout, which happens only when other suites load
the host (WI-0106 and WI-0209 cover that), but the dependence on `process.cwd()` stays: any later timeout of
a test that uses `inDirectory` fails the tests after it.

## Required behavior

- The two tests above, and every other test in tests/cli.test.ts that reads the repository's own files, find
  those files whatever the process working directory is when they start. For example, they resolve the
  repository root once from the test file's location (`fileURLToPath(new URL('..', import.meta.url))`), not
  from `process.cwd()`.
- A test that times out inside `inDirectory` does not change the working directory or the files of the tests
  that run after it. For example, run the in-process CLI against the fixture without `process.chdir`, or make
  the test's own cleanup wait for its callback before the directory is deleted.
- Show the fix: for example, a test that starts the repository-file tests with the working directory in a
  directory that has been deleted, and that fails while they still use `process.cwd()`.
- No test is skipped, removed, or retried, no assertion is weakened, and nothing limits how many suites run at
  the same time.

## Scope limits

Only tests/cli.test.ts. No change to `src/`, `scripts/`, `vitest.config.ts`, or the time limits of tests,
which WI-0106 and WI-0209 change. WI-0106 also changes tests/cli.test.ts.
