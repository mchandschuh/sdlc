---
title: Status categories and a status registry for integrating systems
priority: nit
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

`.docs/work-item-statuses/approaches.md` (WI-0081) compares four ways to define statuses for systems simpler and more
complex than this repository's flow, and recommends approach D: fixed categories that sdlc implements (`agent`,
`user`, `parked`, `done`, `cancelled`), with the recommended status set as the default profile, and statuses an
integrating system may define in a committed registry. Its step 2: "add the category layer and the registry, with
the default profile expressed as a registry, so integrating systems can define their own statuses."

## Required behavior

As approach D and step 2 of the recommendation describe:

- A registry format, versioned and schema-backed, in which each status declares its category; for the `agent`
  category the agent it selects and whether it waits for `dependsOn`; its allowed transitions and who makes each; and
  its order for the "closest to done" tie-breaker.
- sdlc validates the registry itself: every transition target is defined, every non-terminal status has a way out,
  every status is reachable from the initial one, and exactly one initial status exists.
- The default profile (request 0901's set) is expressed as the built-in registry; a repository without a registry
  behaves exactly as with the fixed enum.
- Dependencies, release impact, the steward and user questions key on categories (`done` satisfies `dependsOn`,
  `cancelled` never does), and each record is validated against the registry version it names.

## Scope limits

- Do not change the meaning of the default profile's statuses.
- No profile for any other system is shipped; only the format and its validation.

## Depends on

Request 0902 of roadmap 2026-12-01 (dispatch by status), so that the default profile is proven in this repository's
flow before its shape is frozen into a registry format, as `approaches.md` advises.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0903, phase 09 "orchestration by status and priority".
Reviewed document: `.docs/work-item-statuses/approaches.md` ("Approach D", "Comparison", "Recommendation", step 2).
