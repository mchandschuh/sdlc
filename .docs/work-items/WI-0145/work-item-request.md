---
title: Show the primary-gates-failed attention entry in sdlc-status and the dispatch watcher
priority: low
---

## Observed need

Found in the round 1 review of WI-0097 (finding WI-0097-30000000_FIND-002). WI-0097 adds a needs-user
`attention` entry `{ kind: 'primary-gates-failed', stage: 'needs-user', branch, commit, gates, reason }` to
the dispatch classification of .claude/scripts/sdlc-dispatch-preview.mjs. The entry has no `workItemId`
and no `lock`, and the scripts that present attention entries assume one of the two:

- .claude/scripts/sdlc-status.mjs lists a needs-user attention entry as
  `` entry.workItemId ?? `${entry.lock} lock` ``, so the new entry is shown as "undefined lock" with its reason.
- .claude/scripts/sdlc-dispatch-watch.mjs signs an entry as `${entry.kind}:${entry.lock ?? entry.workItemId ?? ''}`,
  so the signature is `primary-gates-failed:` for every failing commit and branch; the watcher wakes the
  dispatcher on a change of the start list, but not on a failing result for another commit alone.
- .claude/agents/sdlc-claude-entry.md describes needs-user attention entries as "stale locks and stale
  claims" only.

These files were outside WI-0097's owned paths (and agent definitions were a non-goal), so WI-0097 left
them unchanged; its implementation record lists the first two as limitations.

## Required behavior

sdlc-status.mjs shows a `primary-gates-failed` entry by its branch and commit with its reason, and the
dispatch watcher's signature for the entry includes the branch and the commit, so a failure on a new
primary tip wakes the dispatcher. The dispatcher definition names the entry among the needs-user attention
entries it asks the user about.

## Scope limits

No change to how the entry is produced or to the hold itself. Tests use temporary repositories.
