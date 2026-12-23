---
title: Rebuild the sdlc checkout after each sdlc release, so the sdlc repository runs the released code
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0343
---

## Observed need

The owner, on 2026-12-23: "after a release, we ensure that we've rebuilt the checkout and it's made available inside the sdlc
repository", and only after a release.

Agents in the sdlc repository run the main checkout's `bin/cli.js`, which runs the compiled `dist/`. Observed that day: `dist/` was
built at 12:08; WI-0331 and WI-0322 were merged after that, and `sdlc launch` and `sdlc work-item plan-currency` were missing from it.
The merge train and the integrator have a `yarn build` step after a merge. In the merge train it runs only when
`sdlcSourceRepository` names the repository. The setting was `null`, and nothing reported that the step was skipped.

## Required behavior

**Trigger**

- sdlc's committed `.sdlc/release/` configures a `post` invocation of the `release` stage with the condition `success`. It rebuilds the
  main checkout after each release that WI-0343 makes, with no human step. It also runs when pushing is turned off. A failed
  package, publish or deploy stage does not prevent it.
- It is an ordinary invocation of the contract of WI-0356, with its retries, time limit and log. No other repository gets it.
- A release is the only automatic trigger. The build steps after a merge in the merge train and the integrator are removed in the
  same change, and this no longer depends on `sdlcSourceRepository`.

**Build**

- The build contains at least the release commit. When the main checkout is not on the primary branch, does not contain that commit,
  or has uncommitted changes to files the build reads, nothing is built and the user is told why.
- Dependencies are installed first when the lockfile changed.
- The new build replaces the old one in one step, so a command, hook or agent that runs meanwhile sees the old or the new one,
  never a partial one. Two rebuilds at once do not collide.
- A failed build keeps the last working one, leaves the release as it is, and is reported to the dispatcher and the user.
- The build records the commit it was made from. A repeated run for the same commit does nothing.

**Available in the sdlc repository**

- The next `sdlc` call by an agent, a Git hook or a terminal that runs this checkout uses the new build. No session restart and no
  `sdlc use` is needed.
- After the build, a check runs `sdlc --version` from it and compares it with the released version.

**Between a merge and the next release**

- The build is older than the primary branch in that time, by design. The stale-build warning of `launch` compares the build with
  the latest release instead, so it does not appear after every merge.
- Orchestrator scripts run from the checkout's files and load `dist/`, so a merged script can need code that is not built yet. The
  planner states how this is prevented. At the least, such a script stops with one line that names the cause and `yarn build`.
- A merge without a version impact makes no release, so its change waits for the next one. The documentation says so.

README.md, SKILL.md, the integrator definition and the release methodology describe this. Tests use temporary repositories and cover:
a release, a merge without one, pushing turned off, a failed build, a dirty checkout, one on another branch, two rebuilds at once, a
command during a rebuild, and a repeated run.

Related: WI-0356 and WI-0357 (the hook and its runner), WI-0366 (adds packaging and publishing to the same configuration), WI-0367
(binding a repository to a checkout), and the unfiled draft `WI-0119-implementer-dist-stale-after-merge`, which this covers.

## Scope limits

- No bundle is built, installed or bound, and no other repository is changed.
- `sdlcSourceRepository` keeps its other effects.
- `yarn build` by hand stays possible.
