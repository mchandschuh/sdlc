---
title: Triage `[steward-tested]` drafts in batches and turn suitable ones into one agent-definition upgrade
priority: medium
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0381
  - WI-0382
---

## Observed need

Proven overrides arrive from several repositories (WI-0381). Judged one by one, related or conflicting ones are missed, and an improvement
that fits only one repository could reach all of them.

## Required behavior

- A dispatched sdlc agent reviews the waiting `[steward-tested]` drafts as a batch, across repositories, at a configured count or age.
- It decides for each: general, repository-specific, duplicate, or more evidence needed. Each decision records `decidedBy`, the reason,
  the evidence and the time, and is reported back so that the source repository's override history can show it.
- It checks the evidence with code before judging: digests, counts, the base compared with the current definition, and conflicts between
  drafts.
- General and advantageous drafts become one work item that upgrades the agent definitions. It names every source draft and carries the
  marker of WI-0382, so the upgraded planner writes the final text.
- Repository-specific drafts stay overrides where they are.
- A mode `off`, `recommend` or `decide`; the default is `recommend`, in which the user confirms before a work item is created. Changes to
  guards, permissions, models or this policy always go to the user.
- The triage agent is never the author of a draft or of the resulting text.
- A bundle contains the decisions it adopted, so after an upgrade `sdlc agent override diff` can say that a repository's override was
  adopted, adopted in part or declined, and why.
- The agent reads drafts wherever the draft path puts them, also outside the approval queue.

## Precondition

The mode `decide` needs `.docs/repository-guidelines.md` in the sdlc repository. Without it the mode is refused with one line.

## Scope limits

No other request drafts are decided here. The agent changes no definition and plans nothing.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
