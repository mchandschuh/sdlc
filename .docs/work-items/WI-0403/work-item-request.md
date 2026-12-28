---
title: "Repository initialization: check gates when they are committed, and do not inherit gates from the user's home configuration"
priority: high
authoredBy: genadv session, for the repository owner
fromRepository: genadv
---


## Observed need

In genadv (`~/src/github/genadv`), from its commits and `.git/sdlc-orchestrator/events.jsonl`. Times are UTC.

- The repository was bound to sdlc (`a948be2`) before it had a `package.json` or a `.sdlc/config.json`.
- 2026-12-23T23:33:05: a `config-changed` event shows the effective `gates` as `yarn typecheck`, `yarn build`, `yarn test`,
  with the layers `user` (`~/.sdlc/config.json`) present and `user-repository` and `repository` absent. The shipped default is
  `[]`, so the gates came from the home file. Nothing in the repository declared them.
- 2026-12-24T19:14:04: those gates failed on master `4ad5d75` and set the master-broken signal. At 19:45:29 they failed on
  `ef2ca1a` with "Couldn't find a package.json file". That commit's tree holds neither `package.json` nor `.sdlc/config.json`.
- `b906a95` (WI-0001) added both files. WI-0001 could be merged only after the user's `primary-gates-admit` (19:45:51).
- On 2026-12-28 the signal was still set and held WI-0002 and, through it, the rest of the work. Why it outlived the fix is the
  subject of the draft `WI-0001-sdlc-claude-entry-master-broken-never-cleared-no-node-modules`, not of this one.
- After dependencies were installed in the main checkout, all gates passed on `bcef60a` (21:03:23), the signal cleared, and the
  merge train merged WI-0002 eight seconds later.

Two causes in how a repository is initialized:

1. **Gates are inherited from outside the repository.** `gates` is accepted in the home file, so a repository without committed
   gates silently gets those of the machine it runs on. The same commit can pass on one machine and fail on another. On this
   machine, 7 bound repositories in the registry have no committed `.sdlc/config.json` and no per-user file, so they resolve to
   the home file's yarn gates; 5 of those 7 have no `package.json` on their primary branch (checked 2026-12-28).
2. **Nothing checks gates when they are committed.** The pre-commit handler in `scripts/git_hooks.mjs` validates work items,
   the guidelines and test-case markers, and never looks at `.sdlc/config.json`.

A commit check alone would not have caught this incident: no commit contained the failing gates. Both changes are needed, or
the check must also cover the effective gates when a repository is bound.

## Required behavior

- A commit that adds or changes `gates` in `.sdlc/config.json` is checked by the pre-commit hook against the tree being
  committed, not the working tree. A configuration that is not valid, or a gate that cannot run on that tree (for example a
  `yarn` or `npm` gate with no `package.json`, or one naming a script the `package.json` lacks), blocks the commit. Each finding
  names the gate, what is missing and the remediation.
- Removing or renaming what a committed gate needs, for example deleting `package.json`, is caught in the same way.
- Gates come from the repository. `gates` in `~/.sdlc/config.json` no longer applies to a repository that does not declare its
  own; its presence there is reported, with the committed file named as the place to move it to.
- A repository with no declared gates is reported as such when it is bound and when it is launched. It is neither given gates
  from elsewhere nor treated as if its gates had passed. An explicitly committed empty list is a deliberate choice and is
  accepted.
- Binding or initializing a repository tells the user which gates are in force and which layer they came from, and reports
  gates that cannot run on the current primary tip before any work item is dispatched.

## Scope limits and choices for the plan

- Preferred: do both. If only one is done, removing the home inheritance is the one that prevents this incident.
- Removing the home gates changes the 7 repositories above: today they have gates, afterwards none until they commit some. The
  plan must say how each is told, and must not let the change silently turn their gate runs into passes.
- The plan decides whether the per-user repository file and `SDLC_CONFIG` may still set `gates`, and whether the hook only
  checks that gates can run or also runs them. Running full suites in a hook may be too slow; that is a trade-off to state.
- No change to machine settings such as `caps`, `gateConcurrency` or models, which belong in the home file.
- Does not cover clearing the master-broken signal or installing dependencies (the draft named above), or preparing work-item
  worktrees (WI-0318).
- Builds on the layering of WI-0283 and the hook installation of WI-0285; it changes which layers may set `gates`.

The sdlc repository has no `.docs/repository-guidelines.md` on master, so no scope clause is named.
