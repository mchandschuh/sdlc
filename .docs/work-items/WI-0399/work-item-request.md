---
title: Test several repositories at different sdlc versions on one machine
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---


## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C6, `multiple-repositories` (several repositories at different versions), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

The request of WI-0244 calls it very important that repositories on one machine can use different versions
without schema or CLI drift. Bundles coexist, but the home `config.json`, `current.json`, the registry, the
skill link and the shim are shared. Reading the source at that commit (not run): every install run that places
a bundle, including the one a repository's init script makes for an older pinned bundle, replaces the shared
shim with that bundle's copy without comparing versions (`scripts/install.mjs` `placeFile`, lines 1127-1130
and 1234-1236; `scripts/init-template.mjs` line 867).

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C6 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- MUL-01 commits and launch dry runs alternating between two bound versions.
- MUL-02 each repository validated with its own schemas.
- MUL-03 a newer version's record copied into an older repository.
- MUL-04 a committed configuration key only the newer version knows.
- MUL-05 the skill link with two versions.
- MUL-06 a shared setting in the home file.
- MUL-07 two sessions at the same time.
- MUL-08 a terminal set up in one repository used in the other.
- MUL-09 two registered repositories with the same directory name.
- MUL-10 `--repository` from another repository.
- MUL-11 a dependency on a work item of a repository bound to a newer version.
- MUL-12 the init script of the older repository after the newer shim was installed.
- MUL-13 gate runs of two repositories at once.
- MUL-14 `sdlc use` beside a bound repository.

Run the cases against sdlc installed in repositories other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244, WI-0367 and WI-0384.

Leave these to their work items and do not repeat their tests: the choice between bundle and checkout bindings
in one command after the other (WI-0367); `dependsOn` of requests across repositories (WI-0384); the questions
script over several repositories (WI-0200).

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories with their own `HOME` and `SDLC_HOME` and bundles built from throwaway
  sdlc checkouts. They leave the user's real repositories, sdlc home and configuration as they are.
- The other classes of the document (installation, version binding, launch, configuration, records and hooks,
  upgrade and recovery) are not tested here.
