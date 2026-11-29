# Test that schema validation ignores the caller's HOME registry and SDLC_CONFIG

## Observed need

Found in the WI-0087 review (round 1, finding WI-0087-30000000_FIND-002, branch WI-0087-fewer-validator-processes at ee1600d, review commit 59ac2c7).

`validateDocument` in src/core/work-item-validation.ts validates every document with HOME pointed at a `.schema-validate-home` directory beside the document and with SDLC_CONFIG removed. Before WI-0087 it did this through the environment of the `schema-validate` child process; after WI-0087 it also does it for the in-process route, through the `homeDirectory` and `environment` options of `SchemaRegistryConfiguration`. The redirect matters. schema-validate adds every directory listed in `~/.schema-validate/config.json` (and in `$SDLC_CONFIG/config.json`) to the schema roots. When such a directory holds a schema whose `$id` collides with one under `--root`, the finding changes from the real validation errors to `$ [schema] Duplicate local schema identifier <id>: <path> and <path>`. That is the situation of every linked worktree on a machine whose home registry lists the primary checkout's `schemas` directory, which is the case on the operator's machine.

No test proves the redirect:

- In the WI-0087 review, mutation M6 (the in-process route reading the real HOME and SDLC_CONFIG) passed all 15 tests of tests/work-item-request-text.test.ts, because tests/support/git-config-isolation.ts sets `process.env.HOME` to an empty temporary directory for every test file, so the mutant reads no registry.
- Outside vitest, the same mutant with HOME pointing at a registry that lists a root with the same `$id`s returned the duplicate-identifier finding. The final WI-0087 code returned the real findings. Evidence: the WI-0087 review record, EVID-003 and the limitations.
- `git grep schema-validate-home -- tests/` finds no test that asserts the redirect. tests/work-item-dependencies.test.ts only reproduces it for its own direct CLI start.

## Required behavior

Add a test that fails when validation reads the caller's HOME registry or SDLC_CONFIG instead of the redirected ones. For example: set `process.env.HOME` (and, separately, SDLC_CONFIG) to a temporary directory whose `.schema-validate/config.json` lists a schema root holding a schema with the same `$id` as one under the validated root. Then assert that `validateAgainstSchema` and `validateWorkItem` return the same findings as without that registry. Restore the variables afterwards. Cover both validator routes: the in-process route, and the process route forced through an `SDLC_SCHEMA_VALIDATE` wrapper script.

## Scope limits

Tests only, in tests/work-item-request-text.test.ts or a new test file. Do not change src/core/work-item-validation.ts unless the test exposes a defect, and do not change how the suite isolates HOME.
