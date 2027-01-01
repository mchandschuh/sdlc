---
title: "Add sdlc's repository guidelines: vision, Claude as the only required subscription, and small tools over built-in features"
priority: high
authoredBy: google-run-dispatcher design (user request, 2026-12-31)
fromRepository: google-run-dispatcher
---


The sdlc repository has no guidelines file, so no scope clause can be named. This request adds that file.

## Observed need

Users want sdlc to work with hosted services, first by running tests on Google Cloud through a command in `gates`. The owner requires
that sdlc keeps working without any subscription other than Claude, and that its default configuration runs easily in a new
installation without other dependencies. Nothing records this, so neither request acceptance nor a reviewer can hold a change
against it. sdlc defines a file for such rules, `.docs/repository-guidelines.md`, but has none of its own.

## Required behavior

- `.docs/repository-guidelines.md` exists on the primary branch with the content below, `updated` and the change-log date set to
  the day it lands, and `sdlc guidelines validate` passes.
- README.md links it.

````markdown
---
version: 1
updated: 2026-12-31
owner: the repository owner
---

# sdlc: guidelines

## Vision

### Now

sdlc takes a written request through planning, implementation, independent review and integration into the primary branch, with
Claude agents that work in parallel and records that are committed to Git. The user files or approves requests, answers the
questions that agents raise, and approves every push.

### Direction

A fully automated software development process that brings an idea to fruition, from the first description through planning,
implementation, review, release and deployment, with zero to minimal user interaction. The user states the idea and decides in
advance what sdlc may do alone. sdlc asks only when such a decision is missing.

sdlc stays small and is shaped by configuration. It offers many hook points, and at each one a configured command can hand the work
to a tool of the user's choice, for example to deploy to a cloud or to run CPU-intensive work there. Each user can decide how sdlc
works on their own machine without a change to sdlc.

## Scope

## Bounds

- BOUND-1: Features that work only with a paid or hosted service other than Claude.

## Constraints

- CONSTRAINT-1: Claude is the only subscription or hosted account that a user of sdlc needs. Every sdlc feature can be used
  without another one. Publishing sdlc itself is not such a feature, and neither is the place where a user chooses to release or
  deploy their own project.
- CONSTRAINT-2: The shipped default configuration runs in a new installation without setting up anything else. A user needs only
  Linux or WSL with bash or zsh, Node.js, docker, Git and Claude Code. A change that adds to this list changes this clause first. It's
  acceptable to package a docker file with sdlc and have sdlc launch docker containers.
- CONSTRAINT-3: An integration with any other service or tool is optional and off by default. No file that sdlc ships, or that is
  committed to a repository, makes it necessary for the people who use that repository. The default does the same job locally.
  Use repository configuration in the user's HOME directory where appropriate for configuration that doesn't need to be committed.
- CONSTRAINT-4: When a need can be met by a command in configuration, sdlc adds or widens a hook point that runs such a command. It
  does not build in the feature or knowledge of a particular tool or service.
- CONSTRAINT-5: A setting that shapes how sdlc works with a repository can be given in the repository's `.sdlc/` and, in the same
  structure, in the user's sdlc home. The user's own setting wins on their machine, and sdlc shows what it replaces.
  Settings apply in this order, and a later one wins: the defaults sdlc ships; the user's settings for all repositories; the
  repository's committed `.sdlc/`; the user's settings for that repository; the directory `SDLC_CONFIG` names; launch options.
- CONSTRAINT-6: The gates and the test suite of sdlc pass without an account for any service, except claude for integration tests,
  only where appropriate.

## Roadmap

### Now

### Next

### Later

### Not planned

## Change log

- v1 (2026-12-31): First version. Records the direction, a fully automated process from idea to deployment that users shape with
  configured commands, that Claude is the only required subscription, and that the default configuration runs in a new installation
  without other dependencies.
````

## For the planner

- **The owner approves the text.** Vision / Direction follows the owner's words of 2026-12-31: "a fully automated sdlc process
  capable of bringing an idea to fruition, including release/deployment with zero to minimal user interaction". Its last
  paragraph follows the owner's preference, stated the same day, for configuration that invokes custom tools. The sentences about
  deciding in advance, and Vision / Now, are proposals. Scope and Roadmap are empty on purpose: the format allows it, and only the owner
  decides them. Until Scope has clauses, request acceptance, when it is switched on, will leave most requests to the owner.
- **The order in CONSTRAINT-5 is not the order of today.** Today the committed file wins over the user's file for that repository. The
  draft `google-run-dispatcher-machine-local-settings` makes the change. The clause states the rule to reach.
- **WI-0366 also adds this file,** for an escalation area on `.sdlc/release/**`. Whichever lands second adds its part to the existing
  file, raises `version` and adds a change-log entry.
- **Check the list in CONSTRAINT-2.** It is taken from the README's "Quick start". Confirm with an installation in an empty home
  that nothing else is needed, for example Yarn. If something is, add it to the list, and if a subscription is required, notify the user
  of the existing break from the CONSTRAINTS stated above. WI-0397 and WI-0398 test installing and launching in other repositories and
  may already cover this.

## Scope limits

- Only `.docs/repository-guidelines.md` and the link in README.md.
- No change to the guidelines format, to the `acceptance` setting or to any default.
- The direction changes no rule by itself. Agents never push, release or deploy, also after WI-0343, in which a program that is
  not an agent releases and pushes. When WI-0343 lands first, drop "and approves every push" from Vision / Now.
- No fix of an existing feature that breaks a clause. Each gets its own request.
