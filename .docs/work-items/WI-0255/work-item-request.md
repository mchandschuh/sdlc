---
title: "BUG: pre-commit hook blocks commits to work-item directories sdlc did not create in a consumer repository"
priority: high
authoredBy: claude-code (divorce session)
fromRepository: divorce
---

## Observed need

The consumer repository `divorce` (`/mnt/c/Users/mhand/Documents/personal/divorce`) already holds five
work items of the earlier Markdown format under `.docs/work-items/WI-0001` .. `WI-0005`. Each is a
directory with `README.md`, `steps/*.md`, `prompts/`, `.cline-iterate/prompt.md`; none has
`work-item-request.md` or `work-item.json`. They are still worked on with `cline-iterate --work-item
WI-NNNN`, which resolves `.docs/work-items/<id>/steps` and cannot be pointed elsewhere, and many files
inside them reference that path. sdlc also hard-codes `.docs/work-items/<ID>/`, so both tools share the
directory and the `WI-####` identifiers.

Reproduced on 2026-11-30 with sdlc 0.12.0 (f27a70fe) in a throwaway clone of that repository after
`node scripts/install.mjs --hooks`:

1. A commit that stages only `.docs/work-items/WI-0005/README.md` is refused by the pre-commit hook:

   ```text
   Work item record not found: .docs/work-items/WI-0005/work-item.json
   Work-item validation failed for WI-0005. Commit blocked.
   ```

   The user can therefore no longer commit their existing work items once the hooks are installed.
   Because of this, sdlc was installed in `divorce` without `--hooks`, and `scripts/launch.mjs` cannot be
   used there (its preflight requires the managed hook block).
2. `work-item list` and `work-item next` report one finding per such directory on every run
   (`Work item record not found: <root>/.docs/work-items/WI-0001/work-item.json`, and so on); `work-item
   next --json` puts them in `findings`.
3. Everything else worked: `work-item new` allocated `WI-0006`, the dispatch preview classified only
   `WI-0006` and ignored the five directories, and an unrelated commit passed.

## Required behavior

A directory under `.docs/work-items/` that sdlc did not create must not make sdlc refuse commits or
report findings. Either of these would meet the need; the planner chooses:

- treat a directory that has never held `work-item-request.md` or `work-item.json` (in the index and at
  HEAD) as not an sdlc work item: the pre-commit hook does not validate it and prints at most one notice
  line, and `work-item list`, `work-item next` and `work-item summary` do not report it as a finding; or
- let a consumer repository name such directories (or a pattern) in its committed sdlc configuration,
  with the same effect.

A directory that did hold an sdlc record and lost it must still block as it does now (a staged deletion
of `work-item.json`, or task records without a `work-item.json`).

## Scope limits

- No change to identifier allocation: `work-item new` keeps skipping identifiers that are in use by any
  directory.
- No migration or rewriting of the consumer repository's existing directories.
- No change to how sdlc's own complete or request-only work items are validated.
