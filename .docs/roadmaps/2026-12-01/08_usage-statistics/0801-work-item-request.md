---
title: A usage record schema and a marker for option values that may be recorded
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/usage-statistics.md` (WI-0181) plans one JSON line per sdlc CLI invocation (section "The record") and records
the values of only some options, because others are free text or paths (section "Parameters"). Its implementation
plan starts with step 1, the record schema, and step 2, an optional marker on `HelpOption` in
`src/cli/command-types.ts` that makes an option's values recordable, with the value shape it allows.

## Required behavior

As steps 1 and 2 of the plan describe:

- A record schema, `schemas/sdlc-usage-command/v1/`, with the fields of "The record": `schema`, `id`, `at`,
  `durationMs`, `sdlcVersion`, `command`, `outcome`, `exitCode`, `options`, `unknownOptions`, `positionals`,
  `repositoryOption`, `checkout`, `branchKind` and `caller` with its rules.
- An optional marker on `HelpOption` that makes an option's values recordable and declares the value shape it
  allows. Boolean and number options may be marked; a string option only when its values are identifiers or come
  from a closed set. `--work-item`, `--task`, `--priority` and the boolean and number options are marked.
- The help coverage test is extended so that every option is either marked or deliberately left unmarked.

## Scope limits

- No recording yet (request 0802), no toggle (request 0803), no report (request 0804).
- `--title`, `--request`, `--file`, `--repository-root`, `--ref` and every other free-text or path option stay
  unmarked.

## Depends on

The outcome of WI-0239 (planned on 2026-12-01), the agent metrics design, and the decision on the request draft
`WI-0181-reviewer-usage-statistics-after-wi-0239.md`: see the phase README.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0801, phase 08 "usage statistics for the sdlc CLI".
Reviewed document: `.docs/usage-statistics.md` ("The record", "Parameters", "Implementation plan" steps 1 and 2).
