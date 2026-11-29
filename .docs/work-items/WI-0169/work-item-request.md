---
title: scripts/install.mjs needs to install all dependencies
priority: urgent
---

# Details

When we install sdlc into a new repository, we need to install everything, an executable/versioned sdlc (this can be ignored),
as well as the correct version of all the sdlc scripts. We should commit an sdlc version and have some entry scripts int
the repository that validate the version w/ the dist executable along w/ script versions, assuming we're not committing
all those extra resources since they're runtime dependencies and should be resolvable on the user's machine.

The goal is we run install.mjs in a new repository and that repository is now bound to a particular version and it now
has repository local scripts for launch.mjs and .claude/scripts etc. We need to evaluate the pros/cons of committing
these scripts or not committing them, as they're likely to be direct duplicates of sdlc source code. The sdlc-planner
can make a determination after weighing the various factors to determine what's best for the long term healtrh
of sdlc and the repositories it is installed into.
