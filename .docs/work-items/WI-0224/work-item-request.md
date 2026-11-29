---
title: "BUG: work-item new edit writes a second front-matter block when --request holds a complete request document"
priority: low
---

## Observed need

Repository: sdlc (`/home/michael/src/github/sdlc`). Work item: WI-0161. Commit: 43f2244c on master
(2026-11-29T20:55:11Z), subject `WI-0161: request(edit): Prevent needs-user items from blocking dispatch`.
Found by the thirteenth process review of 2026-11-29 (`.docs/process-reviews/2026-11-29.md`).

WI-0161 was flagged for a decision. At 20:52:43Z the dispatcher told the user to record the decision with
`sdlc work-item new edit --work-item WI-0161 --request <file>`, "with the current body plus" the decision. The
content that was passed began with the request's own front matter (the diff of 43f2244c shows it), with the
decision added at the end. `work-item new edit --request` keeps the front matter of the request on master and
replaces everything below its closing `---` line with a blank line and the given content, so the commit wrote
the front matter a second time, into the body. `.docs/work-items/WI-0161/work-item-request.md` on master now
starts:

```text
---
title: Prevent needs-user items from blocking dispatch
priority: medium
---

---
title: Prevent needs-user items from blocking dispatch
priority: medium
---

# Details
```

The command accepted the content and committed it. `work-item list` and `work-item summary` accept the
document, because only the first block is front matter; `work-item summary --work-item WI-0161` prints the
second block as the first lines of the request. Planning copies the body into `request.text` verbatim, so the
stray block reaches the work item's record. The dispatcher noticed it at 20:58:08Z and told the user; it is
still on master.

Count: 1 occurrence. `work-item new` has `--file` for a complete request document since WI-0183 (merged
20:57:12Z, two minutes after this edit); `work-item new edit` has no `--file`, and `--request` gives no sign
that a complete document is the wrong input. Not observed: whether `work-item new --request <file>` does the
same with a complete document; it shares the option's meaning, so the planner should check it.

## Required behavior

- `work-item new edit --request` never writes a request whose body begins with a second front-matter block
  taken from the given content. When the content given to `--request` (inline or read from a file) itself
  begins with a front-matter block as the request document rule defines it (a first line `---`, a YAML
  mapping, a closing `---` line), the command either refuses, with exit status 1, one line that names the
  cause and says how to pass the body alone, and nothing written or committed; or it handles the complete
  document in a defined way. Which of the two is the planner's decision; a silent second block is not an
  outcome.
- A body that merely contains a `---` line elsewhere (a Markdown horizontal rule, a table) is still accepted
  unchanged.
- The same holds for `work-item new --request`, if it shows the same behavior.
- SKILL.md section 3.1 states the rule where it describes `--request` for both commands.

## Scope limits

- No change to the request document rule, to `work-item new --file`, or to how planning copies the body into
  `request.text`.
- No migration or rewrite of existing requests; removing the stray block from WI-0161's request is the
  user's edit, not part of this work item.
- Adding `--file` to `work-item new edit` is one way to handle a complete document; it is allowed, not
  required.
- No change to the agent guard or to any agent definition.
