---
title: Develop tagging release strategy
priority: medium
---

# Details

As of writing, we 'release' by merging into master, but other repositories would
rather bind to a specific version. We should have a release mechanism that can
allow other repositories to bind to a specific released version.

For now we're avoiding automated pushes until the repository is more stable
and minimally confirmed to be working when installed into other repositories.
We may still find other reasons to not release publicly, but we'll see.

The key with this is to create a process, maybe deterministic, for introducing
tags on our master branch to version our software. This also includes ensuring
that sdlc -v reports the correct tagged version. We may also have some release
gates that need to be met. We can provide a .docs/release-methodology.md to
maintain documentation regarding our release methodologies.

We should also ensure agents can find out .docs/* by providing a reference to
it somewhere... in a location they're likely to read before each task starts


This work item generates documentation of the strategy and the path forward.
This work item should create new work items of medium size that can be
implemented one-at-a-time to bring this repository safely to a tagging
release automated system so other repositories can depend on specific version
of sdlc. This -also- may require that we support a mechanism for different
sdlc versions on the same machine, repository dependent, so we'll need a
mechanism of ensuring repositories are using their correct versions, including
any work trees those repositories have. Be sure to take all of these conerns
into account -- and we may need to modify scripts/install.mjs in order to
properly install/bind the correct version of sdlc into each repository.