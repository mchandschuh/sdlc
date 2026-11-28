# Add sdlc work-item dispatch stage classification

## Observed need

Agents for the sdlc process are started by a main-session dispatcher, `sdlc-claude-entry`
(.claude/agents/sdlc-claude-entry.md). Every dispatch decision must come from a deterministic
classification, not from model judgment. Today that classification is an interim script,
.claude/scripts/sdlc-dispatch-preview.mjs (tests: tests/claude-entry-dispatch.test.ts), which lives
outside the CLI, has no response schema, and is not covered by the CLI's quality gates. Before it existed,
dispatching was done by hand: a coordinating session ran ad-hoc readiness checks and briefed each agent,
and an early check misclassified an uncommitted planning draft as planned because it read the working tree.

## Required behavior

Add read-only `sdlc work-item dispatch [--json]` that classifies every work item of the repository into
the stage needing an agent next: plan (request only), implement (planned, every dependsOn complete, no
context-branch commits), review (implementation task implemented on its branch and not reviewed since),
rework (latest review requested changes; round number = review rounds + 1), integrate (work item complete
on its branch), needs-user (three review rounds still requesting changes, or an unreadable record),
blocked (incomplete dependencies, including for rework), in-progress, or other (statuses outside the
lifecycle). It reads only committed Git objects of the primary branch and each context branch, reports the
planner and integrator locks, and has a versioned response schema. Behavior matches the interim script, so
the script can be retired and sdlc-claude-entry switched to the command.

## Scope limits

Classification only: no agent launching, no Git hooks, no writes. No change to work-item or task schemas.
Tests use temporary repositories, never the repository's own .docs/work-items data.
