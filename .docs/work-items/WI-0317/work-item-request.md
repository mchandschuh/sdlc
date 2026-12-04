---
title: Keep the test suite independent of a caller's SDLC_CONFIG
priority: low
authoredBy: sdlc-reviewer WI-0242
fromRepository: sdlc
---


## Observed need

Found in the WI-0242 review (round 1, repository /home/michael/src/github/sdlc, branch
`WI-0242-hook-output-contract` at 29f3dffe, finding WI-0242-30000000_FIND-003).

Several tests of tests/git-hooks.test.ts run the real CLI (directly, or through the installed pre-commit hook)
with `{ ...process.env, HOME: <temporary home> }`, so a caller's `SDLC_CONFIG` reaches the CLI. The CLI then
loads `$SDLC_CONFIG/config.json` as a configuration layer, and the tests' results depend on it. With
`SDLC_CONFIG` set to a directory that does not exist, these tests fail; they pass with it unset
(evidence: the WI-0242 worktree's `.claude/.scratch/WI-0242/reviewer-sdlc-config-probe-all.txt`, run from a
copy of the branch):

- `WI-0049-10000000_TC-EXTRA-FILES-NOT-EXEMPT keeps directories with files other than the request and no work-item.json guarded`
- `WI-0072-10000000_TC-HOOK-FRONT-MATTER-ACCEPTED accepts front-matter requests, including one written by work-item new`
- `exercises work-item start and task-processing branch enforcement through installed hooks` (unmarked)
- WI-0242's new `WI-0242-10000000_TC-VALIDATION-FINDINGS-REMEDY`, which the WI-0242 review requires to be fixed in that work item (FIND-001).

The WI-0187 helpers in the same file already pass `SDLC_CONFIG: undefined`, and
tests/support/cli-command-fixture.ts removes it for the characterization runs. tests/support/git-config-isolation.ts
isolates HOME and the Git configuration for every test file, but it leaves `SDLC_CONFIG` alone.
Work items often state the rule "tests do not read a caller's SDLC_CONFIG" as a non-goal, and today each test has
to enforce it by itself. `SDLC_CONFIG` is not set in a normal shell, so the failure appears only when someone
runs the suite with it set: for example, a shell that exported it while trying the WI-0187 schema layer, or an
agent environment that sets it.

## Required behavior

- No test in the suite reads the `SDLC_CONFIG` of the process that started vitest. Either a vitest setup file
  removes an ambient `SDLC_CONFIG` once per test file, as git-config-isolation.ts removes
  `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM`, or the affected tests remove it themselves. Tests that set their
  own `SDLC_CONFIG` keep working.
- A test proves that the suite passes the same way with `SDLC_CONFIG` set to a directory that does not exist,
  for at least one real-CLI hook test.

## Scope limits

- Tests and test support only; no change to src/, schemas/, bin/ or scripts/.
- Do not change how the suite isolates HOME or the Git configuration.
