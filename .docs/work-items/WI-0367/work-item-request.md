---
title: Always run the current sdlc checkout in the sdlc repository and its worktrees, without sdlc use
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
---

## Observed need

The owner, on 2026-12-23: "the sdlc repository should ALWAYS be using the version of ~/src/github/sdlc", because sdlc implements
new features and "subsequently [does not have] them available to agents working in sdlc, requiring a manual sdlc use invocation".

Observed that day in the sdlc repository:

- **A terminal runs an old bundle.** `sdlc version` in the main checkout and in a linked worktree ran bundle 0.18.0 from
  `<home>/current.json`, while `package.json` was at 0.19.1. The repository has no binding by design, so the shim falls through to
  the machine default, and only `sdlc use` changes that.
- **The orchestrator's agents run the right checkout with an old build.** `scripts/launch.mjs` puts an `sdlc` first on the session's
  PATH that runs the main checkout's `bin/cli.js` (WI-0295). Its `dist/` was built at 12:08; WI-0331 and WI-0322 were merged after
  that, and `sdlc launch` and `sdlc work-item plan-currency` were missing from it. Five tests of
  `tests/install/WI-0331-docs.test.ts` failed there and passed with a fresh build.
- **Nothing rebuilt it.** The merge train and the integrator run `yarn build` after a merge only when `sdlcSourceRepository` names
  the checkout. It was `null`, and nothing reported that. A direct commit to master rebuilds nothing either.

## Required behavior

**One version in the sdlc repository**

- `sdlc`, typed in the sdlc main checkout, in a directory below it or in any of its linked worktrees, runs the main checkout's
  code on the primary branch. This holds in a plain terminal, in an orchestrator session, in agents and in the Git hooks. It
  needs no `sdlc use`, no binding, no environment variable and no PATH change for each terminal.
- The choice is made for each call from the working directory. A PATH entry set when a terminal starts is not enough on its own: it
  would also apply after `cd` into a bound repository, which must keep running its pinned bundle.
- Only a checkout this machine has registered as the sdlc repository is run this way. A directory that merely looks like one is not.
- `sdlc use` and `current.json` do not affect the sdlc repository. An explicit `SDLC_BUNDLE` still does, with a warning, for testing
  a bundle.
- `sdlc version` names the checkout, its commit and this source.

**Always a current build**

- After any change of the primary branch that affects the build, by the merge train, an integrator, a pull or a direct commit, the main
  checkout is rebuilt without a person and without `sdlcSourceRepository` being set.
- A command never silently runs a build older than the primary branch: it waits for or makes the build, or says so in one line and
  names the fix.
- A build replaces `dist/` in one step, so a command, hook or agent that runs meanwhile sees the old or the new build, never a
  partial one. Simultaneous rebuilds do not collide.
- A failed build keeps the last working one, is reported to the dispatcher and the user, and does not undo the merge.

**Worktrees**

- Process commands and hooks in a worktree use the main checkout's code. Tests and gates that check a branch's own change keep running
  that worktree's code, and the documentation says which is which.
- When records or schemas of an older branch do not fit the newer code, the command says that the branch is behind the primary branch
  and names the rebase as the fix. No older version is run instead. The existing rebase process carries it out; for a planning
  branch, that is merging the primary branch into it.

**Documentation**

- `sdlc --help` says how the version is chosen and lists `sdlc version`, which gets real help. `sdlc bind --help` says that no
  `sdlc use` is needed afterwards, and `sdlc use --help` that it does not affect bound repositories or the sdlc repository.
- README.md gets a short section "Which version runs?" near the top, linked from the task index. The opening of "Version-independent
  shim", which still says that a later item installs the shim, is corrected. SKILL.md and "Developing sdlc itself" match.

**Tests** use temporary homes and repositories and cover: the main checkout, a subdirectory and a worktree; moving between the sdlc
repository and a bound one in one terminal; a look-alike directory; a stale, missing and failing build; two rebuilds at once; a
command during a rebuild; an old branch with an incompatible record; and `current.json` naming another version.

This changes a rule of the shim, which today "never resolves into an sdlc source checkout" (README.md), for the sdlc repository only.
Related: WI-0295 (complete), and the unfiled drafts `WI-0119-implementer-dist-stale-after-merge` and
`WI-0330-sdlc-stability-improver-proposal-only-drafts-unreported`; the planner says what this item covers of them.

## Scope limits

- Bound repositories keep running exactly the bundle they pin. Nothing changes for them.
- The sdlc repository stays unbound. No bundle is built or installed for each merge.
- `sdlcSourceRepository` keeps its other effects and is not set by this item.
- No override of a single bound repository's version through `sdlc use`.
