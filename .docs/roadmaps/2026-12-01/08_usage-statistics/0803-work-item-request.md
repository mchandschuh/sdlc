---
title: An installer option that switches usage statistics on or off for a clone
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/usage-statistics.md` (WI-0181) recommends a per-clone toggle in the local Git configuration,
`sdlc.usageStatistics`, set through a new installer option. Step 5 of its plan adds the option, and a guard rule,
because the installer calls Git itself, which the agent guard does not analyse.

## Required behavior

As step 5 of the plan describes:

- `scripts/install.mjs --usage-statistics on|off` sets or unsets `sdlc.usageStatistics` in the local Git
  configuration of the repository it runs in, and reports it as a `usageStatistics` entry of the installer's JSON
  report. Without the option the setting is left as it is.
- The agent guard blocks an agent from running `install.mjs --usage-statistics`.
- The installer's help says that statistics stay local and are off by default; SKILL.md section 7 describes the
  option.

## Scope limits

- Do not change any other installer step or its report entries.
- The setting is never committed.

## Depends on

Request 0802 of roadmap 2026-12-01 (the recording that reads the setting).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0803, phase 08 "usage statistics for the sdlc CLI".
Reviewed document: `.docs/usage-statistics.md` ("Option 1", "Recommendation", "Implementation plan" steps 5 and 7).
