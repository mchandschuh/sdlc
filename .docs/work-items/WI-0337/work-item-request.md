---
title: "BUG: work-item validate exits 1 with EACCES on cleanup for implementation and review tasks in a repository without schemas"
priority: urgent
authoredBy: sdlc manual dispatch session
fromRepository: personalpt
---


## Observed need

In the repository `personalpt`, bound to sdlc bundle `0.16.0-2ce15003cb4f` (the `sdlc.id` of its `.sdlc/binding.json`), the planner of WI-0005 cannot validate its plan. The planning worktree is `personalpt-WI-0005-planning` on branch `WI-0005-planning`.

Commands run from the planning worktree, with the shim `~/.sdlc/bin/sdlc` (no `SDLC_BUNDLE` set):

- `sdlc work-item validate --work-item WI-0005 --json`: exit 1, empty stdout, stderr one line:
  `EACCES: permission denied, unlink '/tmp/sdlc-work-item-validation-<random>/WI-0005-20000000-schemas/README.md'`
- `sdlc task validate --task WI-0005-20000000 --json`: the same stderr line, exit 1, no JSON report.
- `sdlc task validate --task WI-0005-30000000 --json`: the same stderr line, exit 1, no JSON report.
- `sdlc task validate --task WI-0005-10000000 --json`: exit 0, `valid: true`. This is the test-strategy task. It has an empty `dependsOn`.

Evidence observed:

- The temporary directory `/tmp/sdlc-work-item-validation-<random>/` keeps a copy `WI-0005-<task>-schemas/` with mode `dr-xr-xr-x`, and its files with mode `r--r--r--`. The validator cannot unlink the copied `README.md` in that read-only directory, so it exits 1 before it writes a report. Sixteen such directories are in `/tmp` now. Some are from 2026-12-05, so the failure is not new.
- Control: `sdlc task validate --task WI-0296-20000000 --repository-root <sdlc checkout>` exits 0. That checkout has its own `schemas/` directory. The personalpt repository has no `schemas/` directory.
- With `SDLC_BUNDLE=0.16.0-2ce15003cb4f` set to the pinned bundle, the crash for `WI-0005-20000000` is the same.
- Difference observed, not proven as the trigger: the implementation and review task records each have a task-level `dependsOn` that names a task of the same work item (`WI-0005-10000000`, `WI-0005-20000000`). The test-strategy record has an empty `dependsOn`.

Effect: `work-item validate` cannot pass for WI-0005. The pre-commit hook validates the staged work item with the same validator, so the planning commit is refused. The planner commits nothing, and the plan stays uncommitted in its worktree.

## Required behavior

- `sdlc work-item validate` and `sdlc task validate` in a repository without its own `schemas/` directory print the validation report, valid or with findings, for every task type. They do not exit 1 with a bare EACCES line and no report. This includes a task whose `dependsOn` names another task of the same work item.
- The temporary schema copy is removed whatever the modes of its files and directories. Either the copy is written with owner-writable modes, or read-only entries are made writable before they are removed.
- The pre-commit hook gives the same result for the staged work item as the command does.
- To reproduce: in a repository without `schemas/` and bound to a bundle, add an implementation task record with `dependsOn: [<ID>-10000000]` to a complete work item, then run `sdlc task validate --task <ID>-20000000 --json`. Expected: the report. Observed: EACCES on cleanup, exit 1.

## Scope limits

- The fix is in the validator's temporary copy of the schemas and its cleanup. It changes no schema content, no work item, and no personalpt file.
- Nothing is bypassed. The planner did not use `--no-verify`, did not remove or change the modes of the `/tmp` directories, and did not validate through another sdlc checkout to obtain a pass.
- The `/tmp/sdlc-work-item-validation-*` directories are left as they are. They belong to the validator.
- WI-0005 stays in its planning worktree, uncommitted, until the validator passes for its records.
