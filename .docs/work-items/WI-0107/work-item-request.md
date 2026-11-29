# Keep agent scratch directories out of test collection

## Observed need

Agents keep their temporary files in `.claude/.scratch/<id>/` of the worktree they work in (SKILL.md section 4,
since 9d7eb9c). `vitest.config.ts` sets only `setupFiles`, so vitest's default include pattern applies and its
default exclude list does not cover `.claude/`. Every `*.test.ts` file under a scratch directory is therefore
collected by `yarn test`, by `npm run test`, and by a filtered `npx vitest run <filter>` from the worktree root.

Three occurrences in the sdlc repository on 2026-11-28 and 2026-11-29, found by the process reviews of
2026-11-29:

- WI-0068 implementer, 2026-11-29T00:56Z to 01:00Z. It added a worktree of its base commit at
  `.claude/.scratch/WI-0068/base-worktree` to compare suite runs. Three full-suite runs in that period collected
  53 files instead of 27; 26 of them were under the scratch directory. The results are
  `implementer-isolated-normal-suite-6.json`, `-7.json` and `-8.json` in `.claude/.scratch/WI-0068/` of that
  worktree: 913, 913 and 878 tests instead of 458, with 8, 41 and 42 failed tests, of which 6, 21 and 41 were in
  the scratch copies.
- WI-0060 review round 1, finding WI-0060-30000000_FIND-003, branch WI-0060-cli-help-standard. The reviewer
  exported the base commit into `.claude/.scratch/WI-0060/reviewer-baseline-42944f4/`, as the work item's
  baseline procedure requires. `npx vitest run tests/claude-entry-dispatch.test.ts` then ran two files, the
  second one the scratch copy. The reviewer drafted this request and could not file it, because the permission
  check refused the filing command; this request replaces that draft.
- WI-0064 implementer, 2026-11-28 (watch item W19 of the first process review of 2026-11-29). A tree exported
  under the scratch directory made the suite run 49 files until the implementer deleted the export.

A copy of a base commit is expected to fail the tests that the work item fixes. A suite run with such a copy
present reports failures that are not in the branch and misleading counts, and every duplicated file adds to the
run's load.

## Required behavior

- `yarn test`, `npm run test` and `npx vitest run [<filter>]`, started from the root of the repository or of a
  worktree, collect no file under `.claude/.scratch/`, and collect every test file under `tests/` exactly as
  before.
- A test proves both parts: with a `*.test.ts` file placed under a scratch directory, the collected file list
  leaves it out and still holds the files under `tests/`. That test fails when the exclusion is removed.

## Scope limits

`vitest.config.ts` and one focused test. No change to any other test, to `.gitignore`, to the agent definitions
or scripts, or to where agents keep their scratch files. WI-0068 also changes `vitest.config.ts`.
