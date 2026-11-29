---
title: Installer help, option checking, and preflight checks for consumer repositories
priority: urgent
---

## Observed need

Found while installing sdlc into ~/src/github/llm.

- `scripts/install.mjs` has no help: `node install.mjs --help` performs a full install and prints its
  JSON report.
- Unknown options are ignored: `node install.mjs --hook` (typo for `--hooks`) exits 0 and installs no
  hooks, which an agent or user reads as success.
- The installed hooks run `node <sdlc>/scripts/git_hooks.mjs`, which runs `<sdlc>/bin/cli.js` and
  needs `<sdlc>/dist`, but install.mjs checks none of that. Only `scripts/launch.mjs` checks `dist/` and
  the `yaml` package, and only at launch time.
- `launch.mjs` preflight does not check that the target repository has the sdlc-managed hooks
  installed, so agents can work in a repository where no hook enforces work-item validation or
  test-case markers.
- `launch.mjs` accepts gates that cannot work in the repository: the default `yarn typecheck`,
  `yarn build`, `yarn test` in llm, which has `package-lock.json` and no yarn setup. Nothing warns.

## Required behavior

- `install.mjs -h|--help` prints usage (every option, what each does, what it changes) and changes
  nothing.
- An unknown option or a stray argument exits non-zero with one line naming it, before anything is
  changed.
- install.mjs fails before changing anything, with one actionable line, when the sdlc prerequisites
  the hooks need are missing (`dist/` not built, CLI not runnable).
- `launch.mjs` preflight reports an error when the target repository's hooks directory lacks the sdlc
  managed blocks for the dispatching hooks (`pre-commit`, `post-merge`, `pre-push`), naming the install
  command to run, and a warning when the dispatcher path in those blocks is not this sdlc checkout.
- `launch.mjs` preflight warns when a gate's first word is a package manager whose lockfile is absent
  while another manager's lockfile is present (for example `yarn` gates with only `package-lock.json`),
  or when the gate's executable is not on PATH.

## Scope limits

- No change to which hooks are installed or what they run.
- Gate commands are not executed by preflight.
