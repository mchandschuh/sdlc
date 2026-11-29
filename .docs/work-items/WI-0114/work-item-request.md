# BUG: the agent guard blocks resolving rebase conflicts because HEAD is detached

## Observed need

The implementer and integrator definitions, and SKILL.md section 7, tell an agent that rebases a context
branch onto the primary branch to resolve conflicts, `git add` the files, and continue with
`GIT_EDITOR=true git rebase --continue`. While a rebase stops on a conflict, HEAD is detached. The agent
guard (.claude/hooks/sdlc-agent-guard.mjs) reads the branch with `git symbolic-ref --quiet --short HEAD`,
gets nothing, and `checkWrite` then refuses every Edit and Write in the worktree with "the implementer
writes only in a work item's worktree, on its context branch". So the conflict cannot be resolved with the
file tools at all.

Observed on 2026-11-29 while WI-0070's implementer rebased WI-0070-work-item-dispatch onto master. WI-0067
had added tests at the same place in tests/agent-definitions.test.ts. All three Edit calls that resolved
the conflict markers were blocked. The implementer aborted the rebase, moved its own test so the hunks no
longer touched, amended its commit on the branch, and rebased again without a conflict. That workaround
only works when one side's change can be moved.

## Required behavior

While a rebase is in progress in a linked worktree (`rebase-merge/head-name` or `rebase-apply/head-name`
exists in that worktree's Git directory), the guard takes the branch from that head-name. It then applies
the same write rules as on the branch, so an implementer or integrator can edit the conflicted files of its
own context branch. Detached HEAD with no rebase in progress stays refused. A test covers both cases.

## Scope limits

Only the branch detection of the agent guard and its tests. Do not change which roles may rebase, or the
rebase rules in the agent definitions or SKILL.md.
