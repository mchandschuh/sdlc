---
title: "BUG: the agent guard blocks the read-only sdlc work-item new --help"
priority: low
---


## Observed need

In repository /home/michael/src/github/sdlc, while implementing WI-0233 in the worktree
/home/michael/src/github/sdlc-WI-0233-dispatch-effective-priority, the implementer changed the exit-status
help of `sdlc work-item new` (src/cli/commands/work-item/new.command.ts) and had to update the golden help
file tests/fixtures/cli-help/work-item-new.txt. The documented way is to print the help of the built CLI:

    node bin/cli.js work-item new --help > tests/fixtures/cli-help/work-item-new.txt

The agent guard (.claude/hooks/sdlc-agent-guard.mjs, role implementer) refused the command with
"blocked: no agent files work-item requests: write the request as a draft into
.claude/.scratch/sdlc-work-item-new/requires-approval/ of the main checkout; the request filer files the
drafts the user approves." The `--help` invocation prints text and writes, commits and files nothing.
The implementer re-wrapped the golden file by hand instead, and tests/cli-help.test.ts confirmed it against
the built CLI. Every work item that changes the `work-item new` help hits the same refusal.

## Required behavior

- The guard allows `sdlc work-item new --help` and `-h` (and `node <sdlc>/bin/cli.js work-item new --help`)
  for every role, as it allows other read-only CLI calls.
- Every invocation of `work-item new` that can create a request stays blocked as today.

## Scope limits

- Only the `--help`/`-h` case of `work-item new`; the WI-0232 draft rule and every other guard decision are
  unchanged.
- No change to the CLI itself.
