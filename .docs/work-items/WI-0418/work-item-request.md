---
title: Let machine-local repository settings mirror the repository's .sdlc/ and win over it
priority: high
authoredBy: google-run-dispatcher design (user request, 2026-12-31)
fromRepository: google-run-dispatcher
---


The sdlc repository has no guidelines file, so no scope clause can be named.

## Observed need

A user should be able to shape how sdlc works on their own machine, whatever the repository commits. Today the committed
`.sdlc/config.json` wins over the user's file for that repository, `<sdlc home>/repositories/<slug>-<id8>/config.json`. So a gate
that the repository commits cannot be replaced there, only with `SDLC_CONFIG` or `sdlc launch --gate` at every launch. WI-0283 set
that order and called it "a recorded decision to confirm in planning". The owner now decides the opposite.

The folder name also has a weakness (`src/core/repository-identity.ts`, sdlc master, 2026-12-31). `<id8>` comes from the repository
id: the one in the committed binding, otherwise a hash of the origin URL, otherwise of the path. It does not depend on the sdlc
version. `<slug>` is the directory name of the checkout, so renaming the directory makes sdlc look in a new, empty folder.

## Required behavior

**Two matching places**

- `<sdlc home>/repositories/<repository>/` has the structure of `<repository>/.sdlc/` for everything a user may override: now
  `config.json`, `agent-sections/` (draft `google-run-dispatcher-agent-sections`) and `agent-overrides/` (WI-0369). `agent-sections/`
  and `agent-overrides/` can also stand directly in `<sdlc home>/`, for all repositories, as `config.json` does. A later kind of
  setting supports both places from the start.
- Files that say what the repository is, and not how a user works with it, exist only in the repository: `binding.json` and the
  release configuration `.sdlc/release/`.

**The machine-local file wins**

- The order, lowest first: shipped defaults, `<sdlc home>/config.json`, the committed `.sdlc/config.json`, the machine-local file of the
  repository, `SDLC_CONFIG`, launch options. Only the file for one repository moves above the committed file. The machine-wide
  `<sdlc home>/config.json` stays below it, because its gates would otherwise replace those of every repository.
- Nothing local is hidden. Launch and `sdlc config show` name each local value that replaces a committed one, and show both. This
  matters for lists: a local `gates` replaces the whole list, so a gate that the repository adds later does not run on this machine.
- Agents cannot write the machine-local files, by file tool or by shell (WI-0372).

**A stable folder**

- sdlc finds the folder by the repository id. A renamed checkout directory, or a second clone under another name, uses the same
  folder. `<slug>` is only there for people. Two folders with one id are reported, and nothing is chosen silently.
- A command prints the folder of the current repository and can create it, so that nobody has to know the id.

**Upgrades**

- Both places stay as they are when sdlc is upgraded. Nothing is copied from one version to the next.
- `sdlc bind`, `sdlc doctor` and launch check both places against the version that will run. An unknown key, a rejected value or a
  section for an agent that no longer exists is reported with its file and the fix. `bind` reports before it changes anything.

**Introduction**

- The first launch after this change lists the machine-local values that begin to win because of it.

## For the planner

- This amends the layer order of WI-0283; record the `amends` link. Keep the id in the folder name: without it, two repositories with
  the same directory name would share settings.

## Scope limits

- No change to which keys the committed file may hold, and no merging inside lists.
- No synchronization of local settings between machines.
