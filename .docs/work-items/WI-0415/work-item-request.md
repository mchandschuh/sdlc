---
title: "Make the bundle-proof and release-file build scripts sdlc-dev commands, or record their exceptions"
priority: medium
authoredBy: repository owner
fromRepository: sdlc
dependsOn:
  - WI-0404
  - WI-0405
  - WI-0414
  - WI-0344
  - WI-0364
  - WI-0366
---

## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29. This request joins 2 migrations that were drafted
separately, because each alone is a small, behavior-preserving move and they change the same files. The parts below keep
their own evidence.

## Required behavior

- Everything the parts below require, in one work item.
- The work item is a migration: the commands do what the scripts do on master when the work item starts, with the same
  options, output and exit statuses. It adds, removes and changes no behavior.
- Where two parts each defer the same decision (for example whether a forwarding script remains), the plan makes it once.

## Scope limits

- The scope limits of every part below apply.

## Part 1: Make the clean-installation check of scripts/prove-bundle.mjs an sdlc-dev command, or record its exception

### Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- WI-0344 plans `scripts/prove-bundle.mjs`: "an empty home in a work directory, the bundle installed from its archive, a
  fresh repository set up and bound, and the Git hooks proven, without an sdlc checkout". Its tests run it "as a copy of
  scripts/prove-bundle.mjs that is the only file of its directory", with no `sdlc` on `PATH`.
- WI-0344 was planned before the command-first guidance, so it completes as planned and this work item follows it.

### Required behavior

- The plan decides, and records the reason: either the check is an `sdlc-dev` command (it proves a bundle during sdlc
  development and release), or it stays a file because it must run where no CLI exists, as a recorded exception in the list
  of allowed script files.
- If it becomes a command, the file is removed and the documentation and tests of WI-0344 use the command.

## Part 2: Make scripts/build-release-files.mjs an sdlc-dev command, or record its exception

### Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- WI-0364 (release series) plans "The build script `scripts/build-release-files.mjs` and the four files it writes from one
  commit: `sdlc.mjs`, `install.sh`, the portable bundle archive and `SHA256SUMS`", and `scripts/release-files/`.
- The release series is not changed by the command-first guidance. This work item follows its last work item, WI-0366.
- Any other script file the release series adds is covered here: the plan lists the script files under `scripts/`,
  `.claude/scripts/` and `.claude/hooks/` that the series added and that the list of allowed script files does not hold.

### Required behavior

- For each such file the plan decides, and records the reason: an `sdlc-dev` command (building release files is sdlc
  development), an `sdlc` command, or a recorded exception because the file must run before or without the CLI.
- A file that becomes a command is removed, and the release documentation and tests use the command.
- No change to the bytes of the release files that are built.

## Order and concurrency

The script migrations run one at a time, in one chain: each depends on the one before it. This work item also depends on
every open work item that changes a file it moves, so that it carries their changes into the commands. It is a migration,
not a rewrite: it changes no behavior beyond what the parts name. Where a part names other drafts as running before, after
or beside it, the `dependsOn` of this request is the order in force.
