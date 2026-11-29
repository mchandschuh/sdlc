---
title: Foreign work-item reader must not lazy-fetch objects in partial clones
priority: low
---

## Observed need

Repository: sdlc, work item WI-0151 (branch WI-0151-foreign-depends-on, commit beb27f3), found in its
review (review task WI-0151-30000000, finding WI-0151-30000000_FIND-002).

WI-0151 adds `src/core/foreign-work-items.ts`, which reads another repository's
`.docs/work-items/<WI>/work-item.json` from the primary branch of its registered checkout with
`git ls-tree` and `git cat-file blob`. WI-0151's non-goal `no-network` says: "No network access and no
`git fetch`, `git pull` or `git ls-remote`: only the local checkouts the registry names are read."

The reader runs no network command itself, but when the registered checkout is a partial clone (for
example `git clone --filter=blob:none`), a blob or tree that is not present locally is fetched on demand
from the promisor remote by `git cat-file` and `git ls-tree`. The reader's Git environment
(`gitEnvironment()` in `src/core/foreign-work-items.ts`) removes the repository-locating variables but does
not disable lazy fetching. So `work-item validate`, and the pre-commit hook that runs it, can contact a
remote, and can wait on a credential prompt, while validating a `dependsOn` entry of another repository.
This was found by reading the code; it was not reproduced with a partial clone.

## Required behavior

- The Git commands the foreign work-item reader runs never fetch objects from a remote: set
  `GIT_NO_LAZY_FETCH=1` (Git 2.44 and later) in their environment, or use an equivalent that works with
  the Git versions sdlc supports.
- When the record or tree is not present locally because the checkout is a partial clone, the read gives
  a defined result (for example the `unreadable` result, an unresolved `target` reference naming the
  repository ID and the work-item ID) instead of fetching.
- A test with a local partial clone (a `file://` promisor remote in a temporary directory is enough) shows
  that the object is not fetched.

## Scope limits

- Only `src/core/foreign-work-items.ts` and its tests; no change to `repositoryIdentifier` (see WI-0185),
  `ref resolve`, or other reference resolution.
- No network access in tests.
