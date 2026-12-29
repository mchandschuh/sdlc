---
title: Test work-item commands, Git hooks and release checks in another repository
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---

## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C5, `records-and-hooks` (work-item commands, Git hooks and releases), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

Reading the source at that commit (not run): the post-merge release reminder appears after every merge,
`work-item proof-check` runs vitest, and without an sdlc source repository configured, drafts about sdlc
defects stay in the sdlc home and are not filed.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C5 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- REC-01 create, list and read a request.
- REC-02 ordinary code commits, merges and pushes.
- REC-03 an invalid record committed from a subdirectory and a linked worktree.
- REC-04 a repository with its own `.docs/work-items/`, `schemas/` and `INDEX.md`.
- REC-05 the release reminder where releases are made another way.
- REC-06 pre-push without `package.json` or with another version or tag scheme.
- REC-07 a SemVer tag pushed from a feature branch.
- REC-08 tests in another language than TypeScript, JavaScript or C#, or another runner than vitest.
- REC-09 `acceptance` on without a guidelines file.
- REC-10 an sdlc defect found without an sdlc source repository.
- REC-11 Git identity not configured.
- REC-12 a commit a linked worktree or planning branch does not allow.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244, WI-0338 and WI-0387.

Leave these to their work items and do not repeat their tests: the primary branch of work-item writes
(WI-0338 and part `S01` of WI-0344); the rule that requires version 1.0.0 (WI-0387); several releases in one
push (WI-0218); `sdlc release check` and `create` (WI-0216, WI-0217, WI-0340, WI-0341 and parts `S03` and
`S04` of WI-0344); recognizing tests in C# files (WI-0388); the release remote that a push of the primary
branch may go to (WI-0172).

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories and local throwaway remotes with their own `HOME` and `SDLC_HOME`. They
  leave the user's real repositories and sdlc configuration as they are.
- Nothing is pushed, tagged or published to a real remote.
- The other classes of the document (installation, version binding, launch, configuration, several
  repositories, upgrade and recovery) are not tested here.
