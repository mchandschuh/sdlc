---
title: "BUG: pre-commit validates a branch's records with the main checkout's schemas, so a work item that changes a record schema cannot commit its own records"
priority: high
---

## Observed need

Repository: sdlc. Work item: WI-0109 ("Stop recording review reproducibility digests that nothing computes").
All times are UTC on 2026-11-29.

In the sdlc repository every worktree shares one hooks directory. The installed `pre-commit` wrapper runs the
main checkout's `scripts/git_hooks.mjs`, which validates staged work items with the CLI beside it
(`resolve(import.meta.dirname, '..', 'bin/cli.js')`). That CLI is the main checkout's build of the primary
branch, and it resolves schemas from its own package. A commit on a context branch is therefore validated with
the primary branch's schemas, not with the schemas of the tree being committed.

WI-0109 removes `reproducibility` from the required properties of a review result and tells reviewers to leave
it out. Its own review record follows the changed schema, so the hook refuses it:

- 18:18:32, the dispatcher's reviewer: `git commit` exit 1 with `/result [required] must have required
  property 'reproducibility'` and `Lifecycle status complete requires /result/reproducibility in
  sdlc-task-review/v1/sdlc-task-review.schema.json`. With the branch's own build, `work-item validate`,
  `task validate` and `work-item trace` exit 0 for the same records. Event log, 18:31:29: `agent-finished`,
  "accepted on merits but review commit blocked by master pre-commit hook".
- 18:44:25 and 18:57:46, two re-reviews of the rebased branch, in the session the user started in the
  worktree: the same two findings, and nothing else, each time.

Three refusals on one work item. The reviewers did not use `--no-verify` and did not write placeholder digests,
which the work item forbids. What it cost:

- The user took the work item over by hand (flag at 18:43:56). The first two records were committed past
  the hook; the third is staged and not committed at 19:20.
- Four questions to the user (18:32:04, 18:42:46, 18:49:47, 18:53:15), one dispatcher reviewer run that
  stopped on a collision with the user's session (18:40:34 to 18:42:43), and one planning merge refused the
  integrator lock (WI-0154, 18:49:32).
- WI-0109 is not merged.

This is the first work item whose own records need the schema it changes. The next one is planned: WI-0180
("Remove startedAt/finishedAt tracking", urgent, planning merged as 8afd986) removes two required properties
of the review execution receipt and tells the reviewer to omit them, so its review record meets the same
refusal.

No other commit was refused by a Git hook in the 173 commit and merge calls that the dispatcher's agents made
from 18:13 to 19:05.

## Required behavior

- In the sdlc repository, a commit whose tree carries its own `schemas/` is validated against the schemas of
  the tree being committed. A work-item or task record that conforms to those schemas is accepted, also when
  the primary branch's schemas would reject it.
- A record that does not conform to the schemas of the tree being committed is still refused, with the
  findings the hook prints today.
- The plan says what keeps a branch from passing an invalid record by loosening a schema in the same commit,
  since the hook then checks against the loosened schema.
- When the hook validates with schemas other than the main checkout's, its output says so in one line.
- Tests cover both directions on a temporary repository: a branch that removes a required property and
  commits a record without it (accepted), and a record that violates the branch's schemas (refused).

## Scope limits

- A repository that does not carry the sdlc schemas (a consumer repository) keeps validating with the
  installed sdlc CLI and its schemas, as WI-0053 established.
- No check is removed, skipped or made optional. No option, environment variable or configuration key turns
  validation off, and nothing in this work item allows `--no-verify`.
- The test-case trace check (`sdlc hook precommit testCase`), `pre-push` and `post-merge` are not changed
  unless the same defect is shown for them.
- The records of WI-0109 and WI-0180 are not changed.
- How the hook obtains the schemas of the tree being committed is for the plan.
