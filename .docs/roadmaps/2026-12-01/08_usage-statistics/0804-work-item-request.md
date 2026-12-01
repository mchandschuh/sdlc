---
title: Report usage statistics with sdlc usage report
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/usage-statistics.md` (WI-0181), "Reading the statistics", plans a read-only command, `sdlc usage report`,
that counts the usage records by command, option, stage, agent, caller and exit code over a time window, for the
selected repository or every registered one, and lists the decisions each report informs (unused commands and
options, commands that are mistyped or fail, repeated validation by hooks, slow commands). Step 6 of its plan adds
it.

## Required behavior

As "Reading the statistics" and step 6 of the plan describe:

- `sdlc usage report [--since <date>] [--until <date>] [--by command|option|stage|agent|caller|exit-code ...]
  [--command <path>] [--all-repositories] [--json]` reads `sdlc-usage/commands.jsonl` of the selected repository.
- Without `--by` it prints one row per command: invocations, failing ones (`exitCode` not 0), parse failures, and the
  median and 90th-percentile duration; each `--by` adds a grouping.
- `--since` and `--until` bound `at`; the same file and bounds give the same output, sorted by count and then name.
- `--all-repositories` reads the file of every repository in the `repositories` registry and adds a repository
  column.
- `--json` prints the counts with a response schema; the command has its help metadata, golden help file and
  characterization rows, and SKILL.md describes it.

## Scope limits

- Read-only. No dashboard and no shared store.

## Depends on

Request 0802 of roadmap 2026-12-01 (the records it reads).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0804, phase 08 "usage statistics for the sdlc CLI".
Reviewed document: `.docs/usage-statistics.md` ("Reading the statistics", "Implementation plan" steps 6 and 7).
