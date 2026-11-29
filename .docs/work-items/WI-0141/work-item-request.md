---
title: Agents in any repository file sdlc defects and missing features in the sdlc repository
priority: high
---

Depends on WI-0138 (the `sdlc --repository <name>` option that runs sdlc as if in another repository).

## Observed need

The sdlc agents run in other repositories too (for example ~/src/github/llm, launched with
`node <sdlc>/scripts/launch.mjs`). sdlc-implementer and sdlc-integrator say to file a defective sdlc
command or gate "in the sdlc repository with `sdlc work-item new --title <title> --request <file>`" after
checking `sdlc work-item list` for duplicates. In another repository both commands act on the current
repository, so the request lands in the wrong repository and the duplicate check searches the wrong list.
sdlc-planner, sdlc-strategy-reviewer, sdlc-scope-request-reviewer, sdlc-reviewer and sdlc-claude-entry
give no guidance at all for an sdlc defect or missing sdlc feature.

## Required behavior

- Every sdlc agent definition tells the agent that a bug, defect, or missing feature in the sdlc tooling
  (the sdlc CLI, hooks, gate handling, orchestrator scripts, agent definitions, schemas, SKILL.md) is
  filed in the sdlc repository, where the sdlc agents implement it, using the WI-0138 `--repository`
  option for both the duplicate check and `work-item new`.
- The request has "Observed need", "Required behavior" and "Scope limits" sections, and cites the
  repository and work item where the problem was observed, with the evidence.
- Problems in the target repository's own code are still filed in the target repository, as now.
- When the orchestrator runs in the sdlc repository itself, the instructions file the same requests
  there.
- The agent-definition tests pin that no definition instructs filing an sdlc defect with a bare
  `sdlc work-item new` (without the repository selection).

## Scope limits

- No new CLI command and no automatic filing by scripts; the agents file requests themselves.
- The steward's process-review procedure is unchanged apart from this filing rule.
