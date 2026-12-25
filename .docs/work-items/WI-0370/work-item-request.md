---
title: Show which agent definitions are in force and record them with each run
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0369
---

## Observed need

With per-repository overrides (WI-0369) two repositories on one bundle can run different definitions. The user, the steward and any
measurement must be able to tell which definition an agent run really used.

## Required behavior

- `sdlc agent list` and `sdlc agent show <agent>`, read-only, with versioned `--json` output: per agent the source (`stock` or
  `override`), the definition's digest, the base digest, whether the override is outdated, and the bundle id. Both use the resolver of
  WI-0369.
- Launch, `--dry-run` and `sdlc doctor` name each override in force, each outdated one, and each override file that applies to nothing.
- The orchestrator event log records, at session start, every agent's digest, base digest and source. Each agent run can be tied to the
  definition it used, also after the override changed or was removed.
- Without overrides the output says that all agents are stock.

## Scope limits

Nothing here changes a definition. No prompt text is written to the event log.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
