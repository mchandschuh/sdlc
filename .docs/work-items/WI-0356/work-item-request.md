---
title: "Release stage contract: design and schemas for stages, hooks, retries, environments and receipts"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0159
---

## Observed need

Repositories differ in language, artifacts, destinations and environments. WI-0343 pushes a branch and a tag only, and nothing
defines how a repository packages, publishes or deploys a release. The contract has to be fixed before the parts are built,
because event names and file formats are hard to change later.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

Write a design document under `.docs/` and closed, versioned schemas with examples. The design is easy in the normal case and
gives the user full control when needed.

**Stages and hooks**

- Four stages with named steps: `release` (check, create, push), `package` (build, collect, store), `publish` for each
  destination (check, upload, verify), `deploy` for each environment (apply, health).
- Every stage and every step has `pre`, `action` and `post`, each an ordered array of shell invocations. The action of a stage is
  its steps; a repository can replace one step or the whole action. A replaced action must still report what later stages need.
- sdlc always keeps file hashes, receipts and order, and never overwrites a published version.
- Updating an installation is not a stage of the publisher's pipeline. Its hooks come from the settings of the machine or
  repository that installs, never from the publisher.

**Invocations**

- `id`, `run` (a shell line or an argument list), time limit, working directory, and required variable names, with secret ones
  marked. The event arrives as JSON on stdin with basic `SDLC_*` variables; JSON may be returned to later steps.
- A failed `pre` or `action` stops the stage; a failed `post` warns. Each invocation can override that.
- `post` has a condition `success`, `failure` or `always` (the default). It runs once after the last attempt, also when `pre`
  failed, and receives the result, the duration and the number of attempts.
- Retries: `attempts` (default 1), `delay`, `backoff` and `retryOn` (exit codes or timeout), with a default per stage. All
  attempts share one key, so a script can detect a repeat.

**Configuration**

- `.sdlc/release/release.json` can hold everything. A stage or environment can move to its own file, such as
  `publish.stage.json` or `environments/production.json`; defining the same thing twice is an error. A plain string is short
  for one action with default settings. A stage that is left out does not run.
- Layers in order: built-in, central, repository, environment. `pre` and `post` arrays combine, with outer `pre` first and outer
  `post` last; the most specific `action` replaces the others. Every entry can be traced to its layer. The central layer is
  specified but not built: pinned by version and hash in each repository, able to mark entries as required.
- Package and publish read the configuration of the release commit; deploy reads the tip of the primary branch. The receipt
  records which commit was used.

**Receipts**

- They extend the release receipt of WI-0341, are stored outside the release tree, and record each stage, destination,
  environment, attempt and override. The format allows a shared store later, for CI and several machines.
- One release description serves WI-0343 and every stage.

## Scope limits

Documents and schemas only: no runner and no central configuration. The settings of WI-0340 stay where that item puts them until the configuration commands move them.
