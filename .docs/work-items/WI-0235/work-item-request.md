---
title: Let work-item new add commit-message lines, so the request filer files in one commit
priority: low
---

Requested by: sdlc-reviewer, review of WI-0232 (round 1)

## Observed need

In repository /home/michael/src/github/sdlc, work item WI-0232 (branch WI-0232-request-drafts, tip 9ead3ffe) adds the request filer `.claude/scripts/sdlc-request-filer.mjs`. Each filing commit must carry a `Request-Draft: <key>` line and the configured commit trailer. `sdlc work-item new` gives no way to add lines to its commit message: it commits `WI-NNNN: request: <title>` itself and moves master. The filer therefore replaces that commit afterwards (`git commit-tree`, then `git update-ref`).

The WI-0232 implementation result records the crash window this leaves. A crash between `work-item new` and the update-ref leaves the request on master without its `Request-Draft` line. The next pass then files the same draft a second time, which defeats the rule that the filer never files a draft twice (WI-0232_REQ_008). The second ref update is also one more step that can fail and has to be undone.

## Required behavior

- `sdlc work-item new` accepts extra commit-message lines, for example a repeatable `--message-line <text>` or a `--trailer <text>`. It writes them into the request commit after the subject, separated by a blank line, in the one commit it makes.
- The help, golden help file and characterization rows are updated as the command help standard requires.
- The request filer then passes `Request-Draft: <key>` and the configured trailer through the new option. It drops the commit-tree rewrite, so master never holds a filed request without its `Request-Draft` line.

## Scope limits

- Leave the request document and the subject unchanged, and change no other `work-item new` behavior.
- Leave the filer's lock, idempotency and failure rules unchanged, except that the rewrite step and its crash window are removed.
- The code this request names exists once WI-0232 is merged into master.
