---
title: "Add `sdlc usage report`: usage, cost and outcomes from the metrics journal"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0376
---

## Observed need

Recorded runs are of use only when the user and the steward can ask the same question and get the same answer.

## Required behavior

- `sdlc usage report`, read-only, computes the run, cost and outcome views of the metrics design from the journal: per repository, work
  item, stage, agent, model, agent definition and time range.
- Text and versioned `--json` output with counts, median and p90. The same journal and options give the same bytes; time-dependent values
  use an explicit `--as-of`.
- Prices are data with a start date and a source, not code. A run without a price shows an unknown cost, not zero.
- Open, reconciled, unscored and incomplete runs are counted and shown, never dropped silently.
- By default the report covers the repository it runs in. A report over several repositories is an explicit option.
- The steward may run it for its repository, and its definition says so.

## Scope limits

No dashboard, no database, no Vector. The comparison of agent definitions is a separate work item.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
