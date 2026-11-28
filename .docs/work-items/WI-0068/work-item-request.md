# Isolate test Git invocations from the user's global and system Git configuration

## Details

Tests that build temporary Git repositories run `git` with the invoking user's environment, so Git reads the
user's global configuration (`$HOME/.gitconfig`, `$XDG_CONFIG_HOME/git/config`) and the system configuration.
The fixtures set only a repository-local `user.name` and `user.email`. A global setting such as
`commit.gpgsign = true`, `core.hooksPath`, or `init.templateDir` therefore changes or breaks fixture setup, and the
suite result depends on the machine it runs on.

Make every Git process started by the test suite, including those started by the code under test and by spawned
CLI processes, independent of the user's global and system Git configuration. Prefer one central mechanism (for
example a vitest setup file that sets `GIT_CONFIG_GLOBAL` to an empty file and `GIT_CONFIG_NOSYSTEM=1` for the test
process and its children) over per-file changes. Tests that deliberately exercise a temporary HOME or a global
identity (`tests/git.test.ts`, `tests/work-item-new.test.ts`) must keep working and keep control of their own
environment. Add a guard test that proves the suite passes with a hostile global configuration.

## Observed need

Found during the WI-0057 review (task WI-0057-30000000, round 1). It predates WI-0057 and is suite-wide, so it was
not fixed there.

- 17 files under `tests/` and `tests/support/` invoke `git`; only `tests/git.test.ts` and
  `tests/work-item-new.test.ts` set `GIT_CONFIG_NOSYSTEM` or a temporary HOME, and only for specific tests.
- `tests/support/work-item-fixture-repository.ts` (`createWorkItemFixtureRepository`),
  `tests/work-item-dependencies.test.ts`, and the WI-0057 file `tests/work-item-request-text.test.ts` share the same
  pattern: `execFile('git', ['-C', root, ...args], { encoding: 'utf8' })` with the inherited environment, then
  `git init`, a local identity, `git add`, and `git commit`.
- Reproduction on a copy of the WI-0057 branch at 8a449e8, outside the repository: with `HOME` pointing at a
  directory whose `.gitconfig` sets `commit.gpgsign = true` and `gpg.program = /bin/false`,
  `npx vitest run tests/work-item-request-text.test.ts tests/work-item-dependencies.test.ts` fails 20 of 22 tests
  with `error: gpg failed to sign the data`. With the reviewer's own configuration the same 22 tests pass.

## Non-goals

- Do not change production Git behavior or how the CLI resolves Git identity (WI-0054).
- Do not change the user's global Git configuration.
