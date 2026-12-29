---
title: Test installing and first setting up sdlc in another repository
priority: high
authoredBy: sdlc-implementer WI-0244
fromRepository: sdlc
---

## Observed need

WI-0244 divides what a user needs from sdlc in a repository other than the sdlc repository into requirement
classes. This request is for class C1, `installation` (installation and first setup), in
`.docs/work-items/WI-0244/installed-repository-requirement-classes.md` of the sdlc repository. The section
states the behavior at master `79e219a27` with citations and names the use cases.

Reading the source at that commit (not run) shows places where the setup is likely to fail a user: the quick
start does not name `yarn`; a repository with its own `scripts/init.sh` or `scripts/init.mjs` cannot be bound
without moving it; a tracked hooks directory gets no hooks; the appended hook block does not run after an
`exec` and is shell text in a hook of another language; and a `sdlc doctor` fix line names
`scripts/install.mjs`, which a target repository has only when `sdlc bootstrap` wrote it there.

The sdlc repository has no guidelines file, so no scope clause can be named. The request should be accepted
because it is one of the test work items that the request of WI-0244 asks for.

## Required behavior

Define the requirements of class C1 as test cases (manual tests are allowed) that cover at least these use
cases of the document, with the starting state, action and expected result it gives:

- INS-01 first `install.mjs --bind` on an empty sdlc home.
- INS-02 from there to a passing `sdlc doctor` with only what is documented.
- INS-03 a teammate's clone and the seven quick-start commands.
- INS-04 `yarn` missing when a build is needed.
- INS-05 Node.js too old.
- INS-06 the repository's own `scripts/init.sh`.
- INS-07 tracked hooks directory (husky, `core.hooksPath`).
- INS-08 an existing hook that ends with `exec` or is not a shell script.
- INS-09 a repository without a commit, or a directory that is not a repository.
- INS-10 running the install twice.
- INS-11 binding to an unpushed sdlc commit.
- INS-12 untrusted source and no network.
- INS-13 commits from an IDE or Git client without `node` on `PATH`.
- INS-14 every `sdlc doctor` fix line, followed literally.

Run the cases against sdlc installed in a repository other than the sdlc repository, and record the outcome of
each case. Request a new work item for every failing case, gotcha, installation error or convenience issue that
no work item still open at that time already addresses.

Must be complete before this work item starts: WI-0244, WI-0338, WI-0353, WI-0354 and WI-0367.

Leave these to their work items and do not repeat their tests: installing from a packed archive into an empty
home, binding a fresh repository with it and proving its hooks (WI-0344); naming the primary branch at bind and
install (WI-0353); the `sdlc install` command (WI-0354); binding to an sdlc checkout (WI-0367); refusing a bind
on a branch other than the primary branch or on a detached `HEAD` (WI-0338).

## Scope limits

- The work item fixes nothing and adds no feature; findings become new work items.
- Its tests use throwaway repositories with their own `HOME` and `SDLC_HOME`. They leave the user's real
  repositories, sdlc home, shell startup files and Claude configuration as they are.
- Nothing is pushed, tagged or published to a real remote.
- The other classes of the document (version binding, launch, configuration, records and hooks, several
  repositories, upgrade and recovery) are not tested here.
