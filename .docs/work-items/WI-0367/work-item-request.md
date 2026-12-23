---
title: Bind a repository to a local sdlc checkout, and bind the sdlc repository to itself
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
---

## Observed need

The owner, on 2026-12-23: "the sdlc repository should ALWAYS be using the version of ~/src/github/sdlc", without "a manual sdlc use
invocation". The owner then chose a binding that names a checkout, "so other repositories on a local machine can point to their own
machine local copy of sdlc", with `.sdlc/binding.json` "as authoritative".

Observed that day: `sdlc version` in the sdlc main checkout and a linked worktree printed a warning and ran bundle 0.18.0 from
`<home>/current.json`, while `package.json` was at 0.19.1. `sdlc doctor` failed because `.sdlc/binding.json` does not exist.
`sdlc-binding/v1` can only name an installed bundle, and `sdlc bind` refuses the sdlc repository. In bound repositories the shim
already runs the bundle of the nearest binding without `sdlc use`; that stays as it is.

This reverses one decision of WI-0295, that the sdlc repository never has a committed binding, and one rule of the shim, that it "never
resolves into an sdlc source checkout" (README.md).

## Required behavior

**Binding**

- `.sdlc/binding.json` can name a checkout in place of a bundle: `"sdlc": { "kind": "checkout" }`, with an optional
  `"directory": "../sdlc"`. It stays the only binding file. Existing bundle bindings stay valid unchanged.
- Without `directory` it means the main checkout of the repository itself, also from a linked worktree. Only the sdlc repository may
  use this.
- `directory` is relative to the repository's main checkout, or starts with `~/`. An absolute path is accepted with a warning that it
  works on one machine only.
- A commit, tag or version next to `kind: checkout` is an error that names `sdlc install <version>`.

**Commands**

- `sdlc bind --checkout [<directory>]` writes the binding and commits it, as `sdlc bind <id>` does. `--no-commit` leaves the change
  in the working tree. It is allowed in the sdlc repository, where binding to a bundle stays refused.
- With a directory it prints one warning on standard error, without asking: the repository's behavior changes whenever that checkout
  changes; it may write records an installed version cannot read later; machines without that checkout, such as CI, cannot run sdlc
  there; and how to return to a fixed version. The sdlc repository's own binding prints none.
- `sdlc bind <id>`, and `sdlc install <version>` (WI-0354), replace a checkout binding, and print one line that records the checkout wrote
  may not validate. `sdlc unbind` removes it.

**Resolution**

- Every part follows the binding: the shim, the Git hooks, `sdlc launch`, the agents and the linked skill. The shim's order does not
  change, and a conflicting `SDLC_BUNDLE` is refused as for a bundle binding. `sdlc use` does not affect a bound repository.
- A checkout runs only when it was approved on this machine. `sdlc bind --checkout` approves it. A binding that arrived another way,
  for example in a clone, is refused with one line that names the command to approve it.
- A directory that is missing, is not sdlc or has no working build stops with one line that names it and the fix. No other version runs
  instead.
- `sdlc version` names the directory, its commit, uncommitted changes and the source, with no warning. Its JSON form gets a new schema
  version. `sdlc doctor` accepts the binding and says in one line that a live checkout is used.

**Worktrees**

- Each worktree reads the binding of its own branch. A branch from before the binding gets it by rebasing, or for a planning branch by
  merging the primary branch into it.
- When records or schemas of an older branch do not fit the newer code, the command says that the branch is behind the primary branch
  and names that fix.
- Tests and gates of a branch keep running that worktree's own code. The documentation says which command runs which code.

**Order of the change**

- The installed shim must read the new form before the sdlc repository's binding is committed, because an older shim refuses it. The
  documentation gives the steps, and the sdlc repository is bound as the last one.

**Documentation**

- `sdlc --help` says how the version is chosen and lists `sdlc version`, which gets real help. `sdlc bind --help` says that no
  `sdlc use` is needed afterwards, and `sdlc use --help` that it does not affect bound repositories.
- README.md gets a short section "Which version runs?" near the top, linked from the task index. The opening of "Version-independent
  shim", which still says that a later item installs the shim, is corrected. SKILL.md, "Developing sdlc itself" and the release
  methodology, which say that the sdlc repository is never bound, match.

**Tests** use temporary homes and repositories and cover: the sdlc repository, a subdirectory and a worktree; another repository bound to
`../sdlc`, also from its worktree; moving between repositories with different bindings in one terminal; each form of path; an
unapproved, missing, foreign and unbuilt checkout; extra fields; `--no-commit`; the warning; and `current.json` naming another version.

Related: WI-0295 (complete), WI-0354, and WI-0368, which rebuilds the sdlc checkout after each release. This item does not wait for it:
until it is done, the checkout runs its last build.

## Scope limits

- Repositories bound to a bundle keep running exactly that bundle.
- No second binding file, and no binding to a commit or tag.
- This item does not build the checkout.
