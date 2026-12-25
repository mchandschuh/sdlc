---
title: Create, compare, apply and revert agent overrides, with their history
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0370
  - WI-0353
---

## Observed need

An override is useful only if its reason survives. After an sdlc upgrade the steward and the user must see what the repository had
changed, which problem it solved, what was tried and what effect it had, and what the new bundle changed.

## Required behavior

- `sdlc agent override create | diff | apply | revert | history`, each with help and versioned `--json` output.
- `create` starts from the bound bundle's definition and records its digest and text as the base. `diff` shows base, override and the
  bundle's current definition.
- The history is append-only and committed under `.sdlc/`. Each entry holds the problem, the attempts, the effect, the evidence, the
  decision with `decidedBy` and time, the digests, and the key of a related request draft when there is one.
- `apply` and `revert` validate with the resolver of WI-0369 and commit only their own files to the primary branch, under the
  `main-checkout` lock, as `work-item new` and the `question` commands do. A failure changes nothing.
- Repeating a command with the same content changes nothing. A write based on an outdated digest is refused.
- After `sdlc bind` to another bundle, the affected overrides are reported with the three texts. The user or steward retires an override,
  carries it forward to the new base, or keeps it for another trial. Launch keeps running it, with the warning of WI-0369, until then.
- `apply` is for the user in this work item. Promotion by the steward after a successful experiment is added separately.
- SKILL.md and README.md describe the workflow.

## Scope limits

No automatic merge of prompt texts. No filing of requests in the sdlc repository.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
