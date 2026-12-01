---
title: Record each sdlc CLI invocation and its caller when usage statistics are switched on
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

The CLI keeps no record of its own invocations, and no file under `src/` reads a claim, so the stage and agent of an
invocation are unknown to it (`.docs/usage-statistics.md`, WI-0181, "The tooling today"). The document's plan steps 3
and 4 add the recording: the toggle, the caller rules, the record file in the Git common directory, and the caller
markers of the Git hooks and the state script.

## Required behavior

As steps 3 and 4 of the plan describe:

- `runDiscoveredCommands` reports the matched command path and the outcome to `main`.
- A module, for example `src/core/usage-statistics.ts`, called from `main` after the command has finished, reads the
  toggle (`git config --local --type=bool --get sdlc.usageStatistics`; only `true` switches it on) and the override
  `SDLC_USAGE_STATISTICS=0`, finds the caller (an `SDLC_USAGE_CALLER` marker, then the claim of the work item whose
  branch is checked out, then the main-checkout or integrator lock in the main checkout, otherwise none), builds the
  record of request 0801's schema and appends it to `sdlc-usage/commands.jsonl` in the Git common directory, best
  effort.
- `scripts/git_hooks.mjs` and `sdlc-orchestrator-state.mjs validate` set `SDLC_USAGE_CALLER` for the CLI processes
  they start.
- Tests in temporary repositories, with and without the setting, prove that output and exit codes are unchanged,
  that unmarked option values never appear, and that a failing write is ignored.

## Scope limits

- Never record unmarked option values, positional arguments, the `--repository` name, command output, file contents,
  environment variables other than `SDLC_USAGE_CALLER`, the user or host name, or absolute paths.
- Nothing is committed: neither the setting nor the records.

## Depends on

Request 0801 of roadmap 2026-12-01 (the record schema and the recordable-value marker).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0802, phase 08 "usage statistics for the sdlc CLI".
Reviewed document: `.docs/usage-statistics.md` ("The planned statistics", "Recommendation", "Implementation plan"
steps 3 and 4).
