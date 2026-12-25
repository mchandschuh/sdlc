---
title: "Update the agent metrics design: local run journal, optional Vector history and the definition that ran"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0300
---

## Observed need

`.docs/metrics/agent-metrics-design.md` (WI-0239) is not implemented, and it left the implementation to WI-0181, which finished without
filing it. Since it was written:

- It recommends a separate PostgreSQL database. The owner wants Vector for long-term use, which the design never considers.
- `definition_hash` is computed from the sdlc checkout's file. An overridden agent would be recorded as stock.
- It assumes that agents load through a `~/.claude/agents` link. Bundles replaced that (WI-0300).
- Runs carry `work_item_id` but not the work item's scores, so results cannot be split by complexity.

## Required behavior

- **Storage.** sdlc appends run records to a local journal outside every repository and computes its reports from it. An optional export
  sends the same records to Vector, which keeps the long-term history. sdlc works completely without Vector and without a network. The
  store evaluation is updated and gives the reasons.
- **Contract.** Define and publish the JSON Schema `sdlc-run-record/v1`, owned by sdlc, as the only contract between the journal, the
  reports and any export. It covers corrections and later versions.
- **Definition.** A record names the digest of the definition that ran, its base digest, its source (`stock`, `override` or `draft`), the
  bundle, and the experiment and variant when there is one.
- **Work item.** A record holds the repository's opaque id, the work-item id, and `complexity`, `risk` and `levelOfEffort` from
  `work-item-score.json`, or says that the item is unscored.
- Run identity, outcomes, prices, views and determinism stay as designed unless one of these points changes them. Each change is named.
- Check real transcripts for what the design assumes (a normal end, tool calls, tokens per model) and record what was found.
- The implementation phases are rewritten to match the follow-up work items for the journal, recording, reconciliation, the report and
  the export.

## Scope limits

Design documents, the schema and its fixtures only. No run is recorded. Never store prompt or transcript text. Committed examples are
synthetic.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
