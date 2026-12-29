---
title: "Package stage and sdlc release deliver: hashed artifacts, a local package store and resumable delivery"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0357
  - WI-0341
---

## Observed need

The owner asked on 2026-12-23 that "ideally when each repository performs a release it also performs a publish/package operation
that is versioned and hashed accordingly". WI-0343 plans no package. This replaces the unfiled draft `vector-release-packages`.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- Packages are named entries: a command in any language and the files it produces. sdlc does not know build tools.
- The build runs in a temporary checkout of the release commit, never in a working tree.
- The receipt records repository, version, commit, and each file's name, size, platform, sha256 and location.
- Packages go to a replaceable store. The first is a local directory outside the repository, one location for each repository
  and version. A later store can keep metadata and a pointer in Vector and the bytes in an encrypted bucket, without changing
  what a release records.
- A stored version is never overwritten; the same version with other content is refused.
- The hash is computed in a documented way a consumer can reproduce. For Vector modules it equals the tree integrity of
  Vector's `NodeModuleSourceVerifier`, or the release records both.
- `sdlc release deliver <version>` runs the configured stages after `release` for an existing release, by hand or started by
  WI-0343. It resumes what is missing and does nothing when all is done. `--only <name>` limits it to one destination or
  environment. Stages that later items add join it.
- A failure leaves the tag alone, stays visible as pending, and raises one question with the output once retries are used up.
- Agents cannot run it.

## Scope limits

No remote store, no publishing and no deploying.
