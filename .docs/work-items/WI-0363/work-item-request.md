---
title: Promote and roll back releases between environments
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0362
---

## Observed need

After a release has proved itself in one environment, a person needs to move those same files to the next one, and to go back when it
fails.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- `sdlc release promote <version> --to <environment>` deploys the identical files. It refuses a version that has not met the
  environment's `after` condition, unless `--reason` is given, which is recorded.
- An environment with `confirm` raises a question in the question inbox; the deploy starts only after the user's answer, and the
  receipt records it.
- `sdlc release rollback --environment <name> [--to <version>]` deploys the previous healthy version, or the one named. An
  optional `rollback` action runs instead, for cases such as database changes. No tag is moved.
- After a rollback, automatic deploys to that environment wait until a newer release arrives or the user resumes them.
- `sdlc release status` shows the version, health, history and confirmation of each environment.
- Agents can neither promote, confirm nor roll back.

## Scope limits

No automatic rollback; it can be added once health checks have proved reliable.
