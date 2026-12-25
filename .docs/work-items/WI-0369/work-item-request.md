---
title: Load per-repository agent definition overrides at launch
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0338
---

## Observed need

The owner wants to change an agent's prompt for one repository without a separate sdlc release. Nothing supports that: an installed
bundle is shared, read-only and verified file by file, and `scripts/launch.mjs` (`shadowingDefinitions`) refuses a repository whose own
`.claude/agents` holds a definition with a bundle agent's name (WI-0300).

This replaces the unfiled draft `per-repository-agent-overrides`, which put overrides in the per-user directory of the sdlc home. The
owner's later direction is a folder under the repository's `.sdlc/`.

## Required behavior

- **Location.** `.sdlc/agent-overrides/<agent>.md` overrides the bundle's definition `<agent>` for that repository. It is optional; its
  presence is the override. It is read from the committed tree of the primary branch, never from a working tree, the index or another
  branch, so an agent's unmerged change cannot affect a running agent.
- **One resolver.** One function returns, for each agent, the definition, its source, the base digest, the override digest and the
  repository id. Launch and all later commands use it. It has one override source now and allows others later.
- **Snapshot.** Launch builds a read-only snapshot of the bundle's agents with the valid overrides in place and loads only that, so each
  agent name is defined once. A running session keeps its snapshot when an override changes. Two sessions never share a mutable one,
  and abandoned snapshots are cleaned up.
- **What may change.** Instructions, `description`, `effort` and `skills` may differ from the bundle's definition. `tools` may only be
  reduced, except that `Agent(...)` may name any agent of the bundle. `name`, `hooks` and `model` must match. Any other difference is
  refused.
- **Base and paths.** An override records the digest of the bundle definition it was made from. It refers to sdlc's own files through a
  placeholder that launch resolves to the bound bundle; a literal bundle path is refused.
- **Refusals.** An invalid override, a file that names no bundle agent and a symbolic link stop the launch, `--dry-run` included, with
  one line that names the file and the fix. Launch never falls back silently to the bundle's definition.
- **Outdated override.** When the bundle's definition changed since the recorded base, launch warns and continues with the override.
- **Guard.** The bound bundle's guard runs for an overridden agent with the same role as before. The folder-trust check covers the
  folder that is really loaded.
- `--stock-agents` ignores all overrides for one launch. Without overrides a launch behaves as today.
- A repository bound to an sdlc checkout (WI-0367) that has overrides is refused with one clear line.

## For the planner

This amends WI-0300_REQ_001 (`--add-dir` names the bundle root), WI-0300_REQ_007 (each session runs its own bundle's definitions) and
WI-0300_REQ_010 (the trust check); record the `amends` links. Prove with the real Claude Code, as WI-0300 did, that an override runs,
that its guard blocks a forbidden call, and that editing the file during a session changes nothing.

## Scope limits

- No new agent names, no partial overrides, no change to bundle verification or to any shipped definition.
- Commands to create or apply overrides, and candidate drafts, are separate work items.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
