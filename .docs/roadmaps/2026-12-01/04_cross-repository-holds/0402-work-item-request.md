---
title: The dispatcher places and releases repository-wide holds, and SKILL.md describes them
priority: medium
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/inter-repository-notifications.md` (WI-0191) plans a repository-wide hold that the classification honors and
the watch reports (request 0401 of roadmap 2026-12-01). Its follow-ups F-4 and F-5, "a second one that depends on the
first", make the hold usable: the entry session places it when the user asks, releases it when the watch reports it
satisfied, and the user documentation describes it. Its walkthrough (steps 2, 5 and 6) shows the user asking `app`'s
dispatcher to wait for `lib`'s bugfix, and `app` resuming when the fix lands.

## Required behavior

As F-4 and F-5 of `.docs/inter-repository-notifications.md` describe:

- **F-4.** In `.claude/agents/sdlc-claude-entry.md`: when the user asks, the entry session places a hold with the
  state script; on a watch line with `holdsSatisfied` it releases each satisfied hold, tells the user which
  dependency landed, and then runs its dispatch cycle as usual. It never places a hold on its own initiative.
- **F-5.** SKILL.md describes holds: what they hold and what continues, how they are placed and released, and that
  both repositories must be registered on the same machine.

## Scope limits

- Do not change the hold commands, the classification or the watch (request 0401).
- The entry session places or releases a hold only on the user's request or on a satisfied hold.

## Depends on

Request 0401 of roadmap 2026-12-01 (the repository-wide hold).

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0402, phase 04 "cross-repository holds".
Reviewed document: `.docs/inter-repository-notifications.md` ("The plan": F-4 and F-5; the walkthrough).
