---
title: "Deploy stage: named environments with health checks, order and hooks"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0359
---

## Observed need

Repositories need to deploy the same release to several environments, such as dev and production. A branch for each environment
would mix their settings in merges and build production's files anew. sdlc also releases from the primary branch only.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- Named environments live side by side on the primary branch. Each sets its variables, `automatic` or `confirm`, `after` (with an
  optional minimum healthy time), retries and hooks. An environment named `production` defaults to `confirm`.
- Deploys use the stored package files, checked by hash, and never build again. Publishing is not required.
- Steps: `apply`, then an optional `health` check. A failed health check marks the deploy as failed.
- The environment's configuration comes from the primary branch tip, and the receipt records that commit.
- One deploy at a time for each environment. When several releases arrive meanwhile, only the newest is deployed next;
  `queue: all` deploys each.
- `automatic` environments run as part of `sdlc release deliver`.
- Tests cover order, a failed health check, the queue, a changed configuration and an interruption.

Related: WI-0346, which comes before any unattended production deploy.

## Scope limits

No built-in cloud target: deploys run the user's commands. One machine delivers a repository. No promotion or rollback.
