---
title: "Portable bundle archive: install a packed sdlc bundle on any machine"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
---

## Observed need

A release should carry a ready-made bundle, so installing sdlc needs no checkout, no yarn and no build. Today's archive is tied
to the machine that built it. README, "Prune, uninstall, pack and archive install": "the archive keeps the final paths of its
build", and "Symbolic links are not archived and never followed, so the links of `node_modules` are missing".
`scripts/build-bundle.mjs` writes the final absolute path into the bundle, so the agent definitions of an installed bundle
contain the building user's home path, and a published archive would publish it.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- `sdlc bundle pack` writes an archive with no absolute path of the building machine in any member, `node_modules` included.
- `sdlc bundle install --archive` puts the final path of the installing home in place, atomically and before the bundle can be
  used. The installed bundle passes the same verification as one built on that machine.
- One release has one bundle id and content hash on every machine, whatever its home directory.
- No feature of the installed bundle depends on a link the archive leaves out.
- Packing the same commit again gives the same archive bytes.
- The archive installs on every supported platform. When a dependency brings a native file, packing fails and names it.
- Existing installed bundles and bindings keep working.
- Tests pack under one home and install under another with a different path, without network, yarn or a checkout, then run the
  CLI, a hook, `launch --dry-run` and `doctor`. One test searches every member for the building home's path.

Related: WI-0344.

## Scope limits

No upload, no download, and no change to what a binding pins.
