---
title: Agents in any repository file sdlc defects and missing features in the sdlc repository
priority: high
---

## Observed need

The sdlc agents run in other repositories too (for example ~/src/github/llm, launched with
`node <sdlc>/scripts/launch.mjs`). sdlc-implementer and sdlc-integrator say to file a defective sdlc
command or gate "in the sdlc repository with `sdlc work-item new --title <title> --request <file>`" after
checking `sdlc work-item list` for duplicates. Run from another repository's worktree, both commands act
on that repository, so the request lands in the wrong repository and the duplicate check searches the
wrong list. sdlc-planner, sdlc-strategy-reviewer, sdlc-scope-request-reviewer, sdlc-reviewer and
sdlc-claude-entry give no guidance at all for an sdlc defect or missing sdlc feature.

## Approach (decided by the user)

Run sdlc in the sdlc repository: change into the sdlc checkout, then run the duplicate check and
`sdlc work-item new` there. No new CLI option and no dependency on WI-0138. Agents already locate the sdlc
checkout through the `~/.claude/agents` symlink (the `STATE` definition uses
`$(cd "$HOME/.claude/agents" && pwd -P)/../scripts/...`), so the sdlc root is
`$(cd "$HOME/.claude/agents" && pwd -P)/../..`; use that rather than a hard-coded path. Resolve the symlink
first: a logical `cd "$HOME/.claude/agents/../.."` resolves `..` lexically and lands in `$HOME`. For example:

    SDLC_REPO="$(cd "$(cd "$HOME/.claude/agents" && pwd -P)/../.." && pwd -P)"
    (cd "$SDLC_REPO" && sdlc work-item list --json)            # duplicate check
    (cd "$SDLC_REPO" && sdlc work-item new --title ... --request <file> --priority ... --json)

The request file stays in the agent's own scratch directory and is passed by absolute path.

## Required behavior

- Every sdlc agent definition tells the agent that a bug, defect, or missing feature in the sdlc tooling
  (the sdlc CLI, hooks, gate handling, orchestrator scripts, agent definitions, schemas, SKILL.md) is
  filed in the sdlc repository, where the sdlc agents implement it, using the commands above for both
  the duplicate check and `work-item new`.
- The request has "Observed need", "Required behavior" and "Scope limits" sections, and cites the
  repository and work item where the problem was observed, with the evidence.
- Problems in the target repository's own code are still filed in the target repository, as now.
- When the orchestrator runs in the sdlc repository itself, the same commands file there, unchanged.
- Roles the agent guard keeps read-only (`sdlc work-item new` is a state change in
  `.claude/hooks/sdlc-agent-guard.mjs`: read-only, strategy-reviewer, dispatcher, scope-request-reviewer)
  cannot file. Decide and document one rule for them: either they put the complete request text in their
  report for the caller or user to file, as sdlc-advisor already does, or the guard allows exactly
  `sdlc work-item new` when its directory is the sdlc repository. Do not widen the guard otherwise.
- The agent-definition tests pin that no definition instructs filing an sdlc defect with a bare
  `sdlc work-item new` run from the current repository.

## Scope limits

- No new CLI command or option and no automatic filing by scripts; the agents file requests themselves.
- No dependency on WI-0138; the `--repository` option, when it lands, may replace the `cd` form later.
- The steward's process-review procedure is unchanged apart from this filing rule.
