# Phase 11: readiness, merge and completion reports

## Milestone

Three read-only reports exist that the agents can run as gates: whether a work item or task can safely start, whether
a context branch may be merged, and whether current evidence permits marking a work item complete. The reviewer and
integrator definitions, which already name `sdlc work-item merge-check` "if this build registers it", find it
registered.

## Purpose

`.docs/agentic-completeness-phases.md` and `.docs/agentic-sandboxing-phases.md` are the oldest design documents under
`.docs/`. Each defines eight phases, with a recommended future work item per phase. Much of their early phases exists
on 2026-12-01: explicit task `dependsOn` with `task linearize` and `task next`, work-item `dependsOn` with
`work-item next`, `work-item start` with a dedicated worktree, the `work-item trace` matrix, branch checks in the
pre-commit hook, and the pre-push release checks. The commands both documents propose for the later phases,
`work-item readiness`, `task readiness`, `work-item merge-check` and `work-item completion-check`, do not exist;
SKILL.md section 9 lists them as not implemented, and the process reviews of 2026-11-29 record in every review that
`merge-check` is not registered. This phase proposes the three reports, each as a read-only CLI command first, in line
with the rollout practice that `.docs/llm-modularization.md` and `.docs/schema-change-process.md` state: a command
first, used by the agents, and a gate or hook only in a later work item.

## Requests

| File | Title | Priority | Needs first | Filed as |
| --- | --- | --- | --- | --- |
| [1101](1101-work-item-request.md) | Report whether a work item or a task can safely be started | low | Nothing. | |
| [1102](1102-work-item-request.md) | Add sdlc work-item merge-check, a read-only report on whether a context branch may be merged | medium | Nothing. | |
| [1103](1103-work-item-request.md) | Report whether current evidence permits marking a work item complete | low | 1101, 1102 | |

## Before filing

- WI-0168 (planned), "Prepare reliability guardrail work items", researches the failure modes of automated sdlc
  systems and files requests for them; its requests may cover these reports or the phases left out below.
- WI-0216 and WI-0217 (planned) add `sdlc release check` and `sdlc release create`, which cover part of the release
  audit of both documents' phase 8.
- WI-0160 (active), "Support merging work-item as-is w/ passing gates w/ new work item added", concerns what a merge
  may accept, which request 1102 reports on.

## Sources

- `.docs/agentic-completeness-phases.md`: "Readiness semantics", phases 3 (readiness), 7 (merge gates) and 8
  (derived completion), "Evidence limitations".
- `.docs/agentic-sandboxing-phases.md`: phases 1 (branch and worktree boundaries), 4 (merge manifests) and 8
  (completion and release controls), "Security limitations".
- `.docs/process-reviews/2026-11-29.md`: "Gate behavior" of the later reviews (`merge-check` not registered).

## Not proposed

- Controlled task and work-item mutation commands with receipts (completeness phase 4, sandboxing phases 3 and 4)
  and task leases (sandboxing phase 2): a large change to how every agent writes records, for which the reviewed
  documents give no evidence of a current failure; left to WI-0168's research.
- Agent and task-controller isolation (sandboxing phase 5) and CI or protected-branch authority (completeness phase
  7, sandboxing phase 7): they need separate users, a controller process or a hosted CI that this repository does not
  have, and pushing is the user's.
- Lifecycle invariants, linearization and traceability (completeness phases 1, 2 and 5): implemented in large part
  (WI-0034, `task linearize`, `work-item trace`).
- Execution and freshness closure (completeness phase 6): not checked against today's validators by this roadmap;
  left to WI-0168.
