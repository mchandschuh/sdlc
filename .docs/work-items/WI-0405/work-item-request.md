---
title: "Add the sdlc-dev CLI for commands that only develop the sdlc repository"
priority: high
authoredBy: repository owner
fromRepository: sdlc
---


## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- The requests of WI-0291 and WI-0292 name two destinations for a script: the `sdlc` CLI, and an `sdlc-dev` CLI "for commands
  that are only for the development of the sdlc repository".
- No `sdlc-dev` CLI exists. The `bin` of `package.json` holds only `sdlc`, and the README of
  `.docs/transition-scripts-to-sdlc-commands/` says "no `sdlc-dev` CLI exists" and leaves "An optional `sdlc-dev` wrapper" as
  an open decision.
- The command-first guidance (filed with this request) sends development-only behavior to `sdlc-dev`. Until the CLI exists,
  such behavior has nowhere to go except a script, which the guidance forbids.
- The sdlc repository has no `.docs/repository-guidelines.md` on master, so no scope clause is named.

## Required behavior

- A second command, `sdlc-dev`, exists in the sdlc repository and runs from a checkout of it.
- It uses the same command discovery, help, `--json` conventions and exit statuses as `sdlc`, so a command is written the
  same way for either CLI and can be moved from one to the other.
- Its commands live apart from the commands of `sdlc`, so that which CLI a command belongs to is visible from its path.
- `sdlc-dev` and its commands are not part of the installed bundle: a repository that sdlc is installed into has no `sdlc-dev`
  on its `PATH` and none of its code under the sdlc home. A test proves it against a built bundle.
- `sdlc-dev --help` lists its commands; with no command yet, it says so and exits 0.
- The work item adds one real command, so that the CLI is proven by use: the plan chooses a development-only task that is
  done by hand or by a `package.json` script today and names it in its decisions.
- `SKILL.md` and `README.md` say what `sdlc-dev` is, how to run it from a checkout, and the test that separates it from
  `sdlc`: a command that has a use in a repository sdlc is installed into belongs in `sdlc`.

## Scope limits and choices for the plan

- Does not move any existing script. The migration work items do that, and each says which CLI it lands in.
- Does not change `scripts/install.mjs`, `scripts/build-bundle.mjs` or the shim: they run before or without a CLI.
- The plan decides how `sdlc-dev` is started (a second `bin` entry, or another way that works from a checkout that has not
  been built), and whether agents in the sdlc repository find it on `PATH` or call it by path.
- Depends on the command-first guidance work item only for the wording of the rule; either may land first.
