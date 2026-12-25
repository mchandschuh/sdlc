---
title: Close the guard's shell-write gap for the sdlc home and agent overrides
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0338
  - WI-0327
  - WI-0271
---

## Observed need

In a probe on 2026-12-25 the agent guard refused the Write tool for a path of the sdlc home for the steward, dispatcher and implementer
roles, but allowed a Bash command that redirects output to the same path (`echo x > <path>`). An agent could change by shell what it may
not change by file tool, including a definition that later agents run.

## Required behavior

- For the paths a role may not write in the sdlc home, the guard gives the same answer to a shell write as to a file tool: redirects,
  here-documents, `tee`, `cp`, `mv`, `ln`, `install`, `rm` and in-place edits.
- The same holds for `.sdlc/agent-overrides/`, `.sdlc/agent-override-drafts/` and their history in the main checkout. Agents change those only
  through sdlc commands that their role may run.
- Reading stays allowed, and so do the writes that agents need today, for example request drafts in their documented directory. Tests
  pin both.
- A refusal is one line that names the path and the allowed way.

## Scope limits

This prevents mistakes; it is not containment, and the documentation says so. Containment is WI-0346, which this does not wait for.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
