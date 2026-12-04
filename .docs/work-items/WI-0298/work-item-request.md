---
title: "BUG: install.mjs --bind does not migrate the legacy repositories map into the registry"
priority: urgent
authoredBy: claude (personal-tracker session)
fromRepository: personal-tracker
---

## What happened

`node <sdlc>/scripts/install.mjs --bind` was run in a consumer repository (`personal-tracker`) on a machine whose sdlc home had the legacy layout: `~/.sdlc/config.json` with a `repositories` map of four entries (`json-schema-authoring`, `llm`, `divorce`, `personal-tracker`) and no `~/.sdlc/registry.json`.

After the run:

- `~/.sdlc/registry.json` exists and holds exactly one repository, the one that was bound, under the `repositoryId` of its new binding.
- `~/.sdlc/config.json` still holds the whole `repositories` map, unchanged, with all four entries. Its modification time did not change.
- The install report says `"registry": { "status": "present" }`.
- `sdlc --repository sdlc work-item list` fails with: `--repository: repository "sdlc" is not registered in ~/.sdlc/registry.json; run scripts/install.mjs in that repository to register it.` The other three legacy names are not resolvable either.

## What the documentation says should happen

README, section on the registry: "When there is no registry yet, the `repositories` map that older installers wrote to `~/.sdlc/config.json` is migrated into it and removed from that file, which keeps every other property." The installer's `--help` says the same of a default run.

So the three other repositories should have been carried into the registry, and the map removed from `config.json`.

## Why it matters

- Every repository registered by an older installer silently stops resolving by name with `--repository <name>` as soon as any repository on the machine is installed with `--bind`.
- A work item's `dependsOn` entry that names a work item of another repository is resolved through the registry, so such dependencies become "repository unavailable" without any message at install time.
- A consumer repository cannot file a request into the sdlc repository with `sdlc --repository sdlc work-item new ... --from-repository <name>` until someone runs the installer inside the sdlc checkout.
- The stale map stays in `config.json` and is still printed by `sdlc config show --origin` as `/repositories/...  (user)`, which suggests the entries are in effect.

## Suspected cause (not verified)

The report's `registry.status` was `present`, not created or migrated, in a run where no registry existed beforehand. That suggests the bind step, which registers the repository under its new `repositoryId`, creates `registry.json` before the installer's registration step runs, so the "no registry yet" condition that triggers the migration is never true in a `--bind` run. A `--dry-run --bind` on the same machine just before reported `"status": "would-register"` for the registry and said nothing about a migration.

## What is asked for

1. A `--bind` run on a machine with a legacy `repositories` map and no registry migrates the map into the registry and removes it from `config.json`, as documented, and the report says so.
2. A machine already left in the state above (a registry that exists, and a legacy map still in `config.json`) is repaired: either the next installer run or `sdlc doctor` detects the leftover map and migrates it, or `doctor` reports it with the fix. Today `sdlc doctor` prints `registry: ok` on this machine.
3. `--dry-run` reports the migration it would perform.

## How to reproduce

1. A sdlc home with `config.json` holding a `repositories` map of several entries and no `registry.json`.
2. In a consumer repository on `master`, run `node <sdlc checkout>/scripts/install.mjs --bind`.
3. Read `~/.sdlc/registry.json` and `~/.sdlc/config.json`, and run `sdlc --repository <a legacy name> work-item list`.

Observed with the bundle `0.16.0-ca62dfdda8ec` built from sdlc commit `d6fce23b7f9b7b9d94a91374de39afd19c5a39fc`.
