---
title: Minimal Git hook output with agent notices, and remediation-focused hook failures
priority: high
---


## Observed need

In repository /home/michael/src/github/sdlc, WI-0118 ("Reduce git hook noise", branch
`WI-0118-quiet-git-hooks`) stalled at rework round 3 and was flagged for the user. Its REQ_001/REQ_002 require
a successful hook to print nothing. WI-0187 (complete on master) added a pre-commit notice in
`scripts/git_hooks.mjs` ("Validating staged work items with the schemas of the tree being committed ...")
that its REQ_003 and tests TC-BRANCH-SCHEMA-ACCEPTED / TC-BRANCH-SCHEMA-REFUSED require
(review finding WI-0118-30000000_FIND-005). WI-0184 hit the same tension with the pre-push skip lines.
The "print nothing" rule is wrong: a hook's output is sometimes how an agent is reminded to act.

The user decided (dispatcher session, 2026-11-30): replace WI-0118 with a new work item addressing the same
root cause. Successful hooks print minimal information but may carry a message to the agent. Failed hooks
focus on findings and include the likely remedial actions the agent needs to take to pass the hook.

## Required behavior

- A successful Git hook (pre-commit, commit-msg, post-merge, pre-push and any other installed handler)
  prints nothing except deliberate, short notices addressed to the agent or user (for example a reminder
  to perform an action, or the WI-0187 schema notice). Progress, banners and diagnostic chatter are removed.
- Each notice a successful hook may print is listed in one place (code and SKILL.md section 7), so a new
  notice is a deliberate decision.
- A failed hook prints its findings first, one per problem, each with the likely remedial action (the
  command to run or the change to make) needed to pass the hook. No unrelated output precedes or buries them.
- SKILL.md section 7 and `.cline/README.md` describe this contract consistently.
- Existing hook tests are updated; tests pin silence on success, the allowed notices, and the
  finding + remedy form on failure.

## Scope limits

- Supersedes WI-0118; the planner should take over its useful work from branch `WI-0118-quiet-git-hooks`
  and account for WI-0184 (pre-push skip lines), either absorbing it or ordering after it.
- WI-0187's schema notice may stay as an allowed notice; its behavior otherwise unchanged.
- No change to what the hooks check or when they block; only what they print.
