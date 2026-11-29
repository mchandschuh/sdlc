---
title: Agent scratch file names collide between rounds of the same role
priority: low
---

## Observed need

Repository: sdlc (github.com/mchandschuh/sdlc), work item WI-0089, re-review in round 1 after the integrator rebased the branch.

The agent definitions tell every agent to name its scratch files `<role>-<purpose>` under
`.claude/.scratch/<ID>/` and never to change another agent's files. A later agent with the same role on the
same work item, such as a re-reviewer after a rebase or a reviewer in round 2, gets the same role prefix, and
nothing in the naming rule tells the two apart. In WI-0089 the re-reviewer ran its gates into
`reviewer-typecheck.txt`, `reviewer-build.txt`, `reviewer-suite-run-1.json`, and `reviewer-suite-run-1.log`.
Those names had already been used by the round-1 reviewer, so the round-1 full-suite JSON was overwritten. That
JSON held the failed run behind the round-1 finding WI-0089-30000000_FIND-003. The WI-0089 review record
(.docs/work-items/WI-0089/steps/WI-0089-30000000-review.yaml, re-review limitations) records the loss.

## Required behavior

- An agent can always choose scratch file names that no earlier agent of the same role on the same work item
  has used. For example, the naming rule could include the round, or mark a re-review
  (`reviewer-r2-suite-run-1.json`, `rereviewer-...`), or tell the agent to list the directory before writing
  and pick unused names.
- The rule applies to every agent definition that has the scratch directory section.

## Scope limits

- Change only the scratch-directory guidance in the agent definitions (and SKILL.md if it repeats the rule),
  plus any test that pins that text.
- Do not change how scratch directories are created, ignored, or removed, and do not rename existing files.
