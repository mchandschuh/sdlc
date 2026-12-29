---
title: "Release installer files: install.sh and a single-file sdlc command"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0355
  - WI-0354
---

## Observed need

A user should download one thing, run it, and then type `sdlc` in any repository, without typing `node`. Today a machine gets sdlc
from a checkout or from the bootstrap script of an already bound repository. `scripts/sdlc-shim.mjs` is already executable
through `#!/usr/bin/env node`; what is missing is a way to get it onto a machine without a checkout.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

A build command produces, from one release commit, `sdlc.mjs` (the single-file command: the shim, plus fetching and verifying a
bundle that is not installed, with Node.js built-in modules only), `install.sh` (POSIX sh), the portable bundle archive of WI-0355,
and `SHA256SUMS`.

- `install.sh` checks for a supported Node.js, uses the files beside it or downloads those of its own release, verifies every hash
  before it runs or installs anything, installs the bundle and `<home>/bin/sdlc`, and names the next command, `sdlc install`.
- Without a supported Node.js it changes nothing and says which version is needed.
- Adding `<home>/bin` to PATH uses the marked startup-file block of WI-0331 and asks first; `--yes` and `--no-path` answer in
  advance. Without a terminal or an option it prints the line to add. It never uses sudo.
- `sdlc.mjs` placed by hand as `sdlc` in a PATH directory works too, and offers to fetch its release on first use.
- A rerun is safe, never downgrades silently, and leaves the versions of bound repositories alone.
- `sdlc uninstall` removes what `install.sh` added. The README starts with these steps.
- Tests use temporary homes and a local server: a wrong hash, an interrupted download, no or an old Node.js, a rerun, an upgrade,
  and `sdlc` found by a new bash and zsh.

**Question for the owner:** will the GitHub repository be public? If not, downloads need the user's GitHub login.

## Scope limits

Node.js stays a requirement; no single-executable binary. No npm package, no native Windows support (WSL is supported), no upload.
