---
title: "doc: SKILL.md work-item new edit paragraph still says a key other than title and priority breaks the request rule"
priority: low
---

## Observed need

WI-0156 (branch `WI-0156-request-depends-on`, review round 1) lets the front matter of a
work-item-request.md hold an optional `dependsOn` besides `title` and `priority`
(src/core/work-item-request.ts, `parseRequestDocument`). Section 3.1 of SKILL.md now states the rule
as "the keys `title` and `priority`, and optionally `dependsOn`, and no other key".

The `work-item new edit` paragraph of the same section was not updated. It still lists, as an example
of a request on `master` that breaks the rule and is refused, "a key other than `title` and
`priority`" (SKILL.md line 373 on the WI-0156 branch, line 356 on master). After WI-0156, a request
whose third key is `dependsOn` follows the rule, and `work-item new edit` edits it: its `--title` path
sets the title with `YAML.Document.set` and keeps every other key, so the declaration is kept
(reviewer check in the WI-0156 worktree: `.claude/.scratch/WI-0156/reviewer-new-edit-keeps-dependson.txt`,
a `dependsOn` front matter retitled the way `frontMatterWithTitle` does it parses back with the same
`dependsOn`). An agent that reads the sentence may conclude that `new edit` refuses a request that
declares its dependencies.

## Required behavior

- The `work-item new edit` paragraph of SKILL.md section 3.1 names, as its example of a key that
  breaks the rule, a key other than `title`, `priority`, and `dependsOn` (or refers to the rule above
  instead of repeating the key list), so that it agrees with the rule stated earlier in section 3.1 and
  with `parseRequestDocument`.

## Scope limits

- Documentation only: SKILL.md. No change to `work-item new edit`, the request document rule, or any
  schema.
- If WI-0143 or WI-0150 change the set of allowed front-matter keys first, the sentence names the keys
  the rule then allows.
