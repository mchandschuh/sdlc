---
title: Accept requests from an authorized program once, even when the response is lost
priority: medium
authoredBy: sdlc-claude-entry (owner's roadmap of 2026-12-17)
fromRepository: vector
dependsOn:
  - WI-0338
---


Roadmap item S02 of Vector's intake roadmap. Needed by V16 there.

## Observed need

Vector will file requests for missing vocabulary in module repositories. If the response to a filing is lost, a repeat would create a second work item. Request front matter refuses unknown keys, so an identifier cannot be added there today.

## Required behavior

- A policy names which programs may file requests, with request acceptance in force. It is off unless configured.
- A request carries a stable request ID bound to a digest of its content. The same ID and content returns the existing work item; the same ID with other content is refused. The check and the commit are one step against the primary branch.
- Extend the existing path of approved drafts and the filer; do not add a second one.
- All restrictions on agents stay: an agent still cannot file, approve or accept requests.
- Tests cover a duplicate, changed content, concurrent filing and an interruption after the commit: one work item per accepted request.

Depends on: S01. Related: WI-0270 (active).

## Scope limits

No network service.
