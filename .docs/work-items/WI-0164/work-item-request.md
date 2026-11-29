---
title: "test: pin that each command module sits under its command's first token"
priority: low
---

## Observed need

Found by the round 1 review of WI-0089 (Load only the needed modules when the sdlc CLI starts), finding WI-0089-30000000_FIND-001, on branch WI-0089-selective-command-loading.

WI-0089 changes src/cli/command-discovery.ts so that a CLI start through `main()` imports only `commands/<first argument>.command.*` and the files below `commands/<first argument>/`. This relies on a convention that nothing checks: the first token of every command path a module declares equals the name of its top-level file or directory under src/cli/commands (for example hook/precommit-test-case.command.ts declares `hook precommit testCase`). All 24 command modules follow it today, and WI-0089's implementation result names the limitation.

If a future module breaks the convention, for example src/cli/commands/misc/foo.command.ts declaring `work-item foo`, then:

- `sdlc --help` still lists `work-item foo`, because root help loads every module;
- `sdlc work-item foo` selects only the files under commands/work-item/, finds commands named `work-item ...` there, does not fall back to every module, and fails with `Unknown option: foo` and exit 2.

WI-0089's fallback covers only a group whose selected modules declare no command of that name. No test fails when a misplaced module is added, so the break would surface only when someone runs the command.

## Required behavior

Make a command module whose command path's first token differs from its top-level file or directory name under src/cli/commands fail a test, with a message that names the module and the expected location. For example, add a test next to the existing discovery tests in tests/command-discovery.test.ts that loads every module through the two-argument `discoverCommands` and compares each command's first token with its file's first path segment. Do not change any command, its help, or its exit codes.

## Scope limits

Only the test (and, if it is the smaller change, a check in src/cli/command-discovery.ts) is in scope. Do not move or rename command modules, and do not change how WI-0089 selects modules.
