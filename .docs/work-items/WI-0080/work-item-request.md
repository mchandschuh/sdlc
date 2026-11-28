# Remove temporary repositories created by the hook tests

## Observed need

Found in the WI-0049 review (round 1, finding WI-0049-30000000_FIND-003). tests/git-hooks.test.ts creates
a temporary repository for every test with `mkdtemp(join(tmpdir(), ...))` (createRepository, and from
WI-0049 also createRealCliRepository, which copies dist/ and schemas/, about 2.3 MB per repository) and
never removes it. On the reviewer's machine /tmp held 1584 `sdlc-git-hooks-*` and
`sdlc-request-only-real-cli-*` directories after repeated suite runs, 51 MB of them from the real-CLI
fixture alone. Other test files, such as tests/work-item-validate-request-only.test.ts, register their
temporary directories and remove them in afterEach.

## Required behavior

Every temporary repository created by tests/git-hooks.test.ts is removed after its test, whether the test
passes or fails, and a suite run leaves no `sdlc-git-hooks-*` or `sdlc-request-only-real-cli-*` directory
behind. Check the other test files for the same pattern and apply the same cleanup where it is missing.

## Scope limits

Test code only. Do not change hook or CLI behavior.
