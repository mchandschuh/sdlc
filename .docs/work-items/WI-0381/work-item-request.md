---
title: File proven agent overrides to the sdlc repository as `[steward-tested]` drafts
priority: medium
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0380
---

## Observed need

An override that demonstrably fixes a shortcoming in one repository may help every repository. The sdlc side needs the text and the
evidence in a form it can compare, not a description.

## Required behavior

- When an override's evidence meets the configured minimum, the steward can file one request draft for the sdlc repository through the
  existing draft path, with `[steward-tested]` at the start of its title.
- The draft holds, in a machine-readable block and in prose: the agent, the shortcoming, the exact tested text, its digest and the base
  digest, the bundle, the attempts, the results by complexity with counts, and the exact report command.
- Code fills in the digests and numbers. A draft whose numbers do not match the report is refused.
- Below the minimum, or for an override marked repository-specific, nothing is filed, and the reason is shown.
- The same override and evidence give the same key, so it is filed once. New evidence updates or supersedes the earlier draft visibly.
- The draft contains no work-item ids, titles, paths or content of the source repository. The repository is named as the existing rules for
  request drafts allow.
- The repository's override history records the key, and later the decision.

## Scope limits

It writes a draft and nothing else: no work item is filed, accepted or planned.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
