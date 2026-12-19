---
title: Wire the reliability check commands into Git hooks and review gates once agents have used them
priority: low
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), asks for five read-only check commands and one test harness as the remedies of failure modes FM-01 to FM-05
and FM-07, filed from these drafts: `WI-0168-implementer-test-proof-check` (`sdlc work-item proof-check`),
`WI-0168-implementer-evidence-check` (`sdlc work-item evidence-check`), `WI-0168-implementer-paths-check`
(`sdlc work-item paths-check`), `WI-0168-implementer-progress-report` (a state command that reports runs without
progress), `WI-0168-implementer-plan-currency` (`sdlc work-item plan-currency`) and
`WI-0168-implementer-guard-conformance` (a conformance test).

A check that is only a command is advice: an agent that does not run it passes. The practice of this repository for a
new gate is to ship it as a command first, let the agents use it across several work items so that its findings are
known to be right, and only then add the hook (`.docs/llm-modularization.md` and `.docs/schema-change-process.md` state
this rollout; `.docs/agentic-sandboxing-phases.md`, phase 6, "Add local hook defense in depth", is the same step). Each of
the draft requests above leaves the wiring out for that reason, and without a request for it the commands stay advice.

## Required behavior

- For each command of the drafts above that has been merged and has been run by agents in at least five work items (the
  plan counts them in the event logs and the review records, and may choose another number with its reason), this work
  item decides, command by command and with the evidence of those runs, whether to wire it in, where, and whether a
  finding blocks or warns:
  - in the Git hooks of `scripts/git_hooks.mjs` (a pre-commit check of the staged paths, or a pre-merge check of the
    branch), under the hook output contract of SKILL.md section 7;
  - in the gates the reviewer and the integrator run, so that a finding sends a work item back;
  - or not at all, with the reason, when the runs show false findings.
- A wired check ships with the evidence that decided it: for each command, the work items that used it, the findings it
  gave, and how many were wrong. A command whose findings were wrong in more than one run in five is not wired until
  its request is amended.
- Each wiring is its own commit, can be switched off in the repository's configuration, and is covered by tests that
  show a finding blocks or warns as decided.

## Scope limits

- Plan it only after at least one of the commands above is merged and has been used; the planner records a planning wait
  for the commands that are not.
- It adds no check of its own and changes no command's findings; a wrong finding is a bug of that command's work item.
- It does not weaken any existing hook or gate, does not change the hook output contract, and does not wire anything
  into a server-side or hosted check.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items, for example one
  per command, instead of producing a large one.
