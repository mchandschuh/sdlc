# Switch sdlc-claude-entry to sdlc work-item dispatch and retire the interim script

## Observed need

WI-0070 adds the read-only command `sdlc work-item dispatch [--json]` with the closed
cli-work-item-dispatch/v1 response. Its request says the command exists "so the script can be retired and
sdlc-claude-entry switched to the command". WI-0070 deliberately does neither (non-goal
`interim-script-retirement`). Its review (WI-0070-30000000) observed:

- .claude/agents/sdlc-claude-entry.md now says to run `node SCRIPTS/sdlc-dispatch-preview.mjs` and that no
  CLI command replaces it until the definition names one. The command has no `start` list with prompts, no
  `attention`, no `counts`, no claims, caps or steward data, and none of the orchestrator-state stages
  (planning-branch and strategy-review stages, scope-request-review, handoffs, re-review, resume,
  needs-user flags), all of which the dispatcher reads from the script.
- The header comment of .claude/scripts/sdlc-dispatch-preview.mjs (line 16) still says the script "is
  replaced by `sdlc work-item dispatch --json` once that command is registered". Once WI-0070 lands the
  command is registered, so that comment is stale.
- On the live repository the command and the script differ only where the script applies orchestrator
  state or configuration: the configured `reviewRounds` (2) against the command's fixed limit of 3,
  handoffs, re-review requests, needs-user flags, and planning-branch stages (WI-0070 review evidence
  .claude/.scratch/WI-0070/reviewer-live-diff.txt in that worktree).
- WI-0086, WI-0097 and WI-0111 each state that their rules also apply to `sdlc work-item dispatch` "if/when
  it replaces the interim script (WI-0070)", but no work item owns the replacement.
- The WI-0070 tests do not distinguish whether rework task records count toward the implementation status
  and review history (removing them from the command's classification still passes every test), although
  the command, like the script, counts them.

## Required behavior

Decide which of the script's outputs the command must carry for the dispatcher (start list, attention,
counts, the orchestrator-state stages, the configured round limit), carry them in a new version of the
response schema or a separate command, switch .claude/agents/sdlc-claude-entry.md to the command, and
retire .claude/scripts/sdlc-dispatch-preview.mjs and its tests, or record why part of it stays. Add a test
that a rework task record committed as `implemented` after a review that requested changes yields `review`
with the next round.

## Scope limits

No change to the classification rules beyond what the dispatcher needs; the command stays read-only.
