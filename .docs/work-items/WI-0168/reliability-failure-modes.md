# Reliability failure modes of automated SDLC systems

Written for WI-0168 ("Prepare reliability guardrail work items"). This is a research report. It changes no command,
schema, hook, agent definition, script, configuration, test or guide, and it plans or starts no work item. Its
remedies are asked for by work items; the failure modes and the work items are linked below.

## How to read this report

**Status commit.** Every work-item status below was read at master commit `623c8b643984fe7b91a1b71fd0c778e097a9c96a`
(the commit that started WI-0168), with `git show 623c8b643984fe7b91a1b71fd0c778e097a9c96a:.docs/work-items/<id>/work-item.json`
for a qualified work item and `sdlc work-item list --json` on master for the rest. A work item that has only a
`work-item-request.md` there is `written` and counts as not complete. The report was first written when this commit
had the id `31e56b70fd94f43b2a2ce3927e825eab3a231055`; master's history was rewritten on 2026-12-23 to replace
home-directory paths, and the statuses read at both ids are the same. One named work item did not exist at this commit:
WI-0313 (FM-09), which the request filer filed on 2026-12-04 from a draft of another author, not of this work item.

**What has changed since.** The report describes the repository at the status commit, and its present-tense statements
are about that commit. On 2026-12-23 (master `5e546478e`), 36 of the 41 existing work items that the table below names
as addressing a failure mode were complete, and so were the work items filed as D2, D3 and D7, so a statement that
something is missing or unchecked may no longer hold.

**The four goals** of the request, used as the goal codes below:

| Code | Goal |
| --- | --- |
| G-RES | The resiliency of the system: it keeps working, and recovers, when something fails or is interrupted. |
| G-HUM | The need for human operator input: how often, and about what, the system must ask the user. |
| G-RAIL | The system going off the rails: an agent or process does something that the work, the plan or the rules do not allow, or reports success that did not happen. |
| G-VIS | Sticking to the repository vision: the work that gets done follows what the repository is for. |

**What "the repository vision" is read from.** `.docs/repository-guidelines.md`, which WI-0154's design asks the owner
to write (`.docs/work-item-request-acceptance/README.md`), does not exist yet; writing it is the owner's decision and
its format is delivered by WI-0263. Until then this report reads the direction from the summary of
`.docs/roadmaps/2026-12-01/README.md`: deterministic code decides and checks while agents judge; the user is asked,
never waited on; work survives interruptions; the status says who acts next; repositories coordinate locally; the
machine is used well and measured. A failure mode threatens G-VIS when it lets work leave that direction or the
owner's written scope.

**Evidence from this repository.** `.docs/process-reviews/2026-11-28.md` to `2026-12-01.md` are the steward's process
reviews of the orchestrator's event log; `.docs/agentic-completeness-phases.md` and
`.docs/agentic-sandboxing-phases.md` are the repository's two earlier design documents on completeness and guardrails
(this report builds on them and does not repeat their phases); the request or `work-item.json` of a work item is cited
by its identifier. Process-review sections are cited by file and the title of the issue.

**Published sources** are given with title and author or publisher, so that they can be found; none was fetched for
this report:

- [P1] Mert Cemri et al., "Why Do Multi-Agent LLM Systems Fail?", arXiv:2503.13657, 2025. Its failure taxonomy (MAST) has
  disobeying the task or role specification, step repetition, unawareness of termination conditions, failure to ask
  for clarification, task derailment, premature termination, and no or incorrect verification.
- [P2] Victoria Krakovna et al., "Specification gaming: the flip side of AI ingenuity", DeepMind blog, 2020.
- [P3] OWASP, "OWASP Top 10 for LLM Applications", 2025, entry LLM06 "Excessive Agency".
- [P4] Michael T. Nygard, "Release It!", 2nd edition, Pragmatic Bookshelf, 2018 (stability patterns: timeouts, circuit
  breaker, bulkheads).
- [P5] Betsy Beyer, Chris Jones, Jennifer Petoff and Niall Richard Murphy (eds.), "Site Reliability Engineering", O'Reilly,
  2016 ("Monitoring Distributed Systems", "Handling Overload", "Addressing Cascading Failures").
- [P6] Lisanne Bainbridge, "Ironies of Automation", Automatica 19(6), 1983.
- [P7] Raja Parasuraman and Dietrich H. Manzey, "Complacency and Bias in Human Use of Automation: An Attentional
  Integration", Human Factors 52(3), 2010.
- [P8] Martin Fowler, "SemanticConflict", martinfowler.com bliki.
- [P9] Qingzhou Luo, Farah Hariri, Lamyaa Eloussi and Darko Marinov, "An Empirical Analysis of Flaky Tests", FSE 2014.
- [P10] Martin Kleppmann, "How to do distributed locking", martin.kleppmann.com, 2016.
- [P11] OpenAI, "Introducing SWE-bench Verified", 2024 (a screening of a benchmark of agent-written code changes found
  that its tests and issue texts do not always judge a change by what the task asked).

## The failure modes at a glance

| Id | Failure mode | Goals threatened | Addressed by (existing, not complete at the status commit) | Filed by this work item | Coverage |
| --- | --- | --- | --- | --- | --- |
| FM-01 | Verification that cannot fail | G-RAIL | WI-0155, WI-0190 | D1 | partial, rest filed |
| FM-02 | Completion accepted on missing, stale or open evidence | G-RAIL, G-RES | WI-0155 | D2 | partial, rest filed |
| FM-03 | Work outside its boundary | G-RAIL, G-VIS | WI-0133, WI-0272 | D3 | partial, rest filed |
| FM-04 | Controls bypassed through gaps in the guard's own parsing | G-RAIL, G-RES | WI-0102, WI-0196, WI-0198, WI-0199, WI-0245, WI-0249, WI-0271 | D7 | partial, rest filed |
| FM-05 | Loops and stalls that nothing counts | G-RES, G-HUM | WI-0175, WI-0241 | D4 | partial, rest filed |
| FM-06 | The operator as the bottleneck | G-HUM, G-RES | WI-0161, WI-0173, WI-0178, WI-0205, WI-0206, WI-0231, WI-0252 | D6 | partial, rest filed |
| FM-07 | Plans and requirements overtaken by later landings | G-RAIL, G-HUM | WI-0214, WI-0259, WI-0260 | D8 | partial, rest filed |
| FM-08 | Concurrent writers on shared state | G-RES | WI-0127, WI-0203, WI-0204 | D4 | partial, rest filed |
| FM-09 | False failures from resource contention | G-RES, G-HUM | WI-0106, WI-0177, WI-0209, WI-0210, WI-0211, WI-0228, WI-0247 | none; the rest is in WI-0313, which this work item did not file | partial, rest in WI-0313 |
| FM-10 | Requests outside the vision, scope or bounds are planned and built | G-VIS | WI-0263, WI-0264, WI-0265, WI-0266, WI-0267, WI-0268, WI-0269, WI-0270, WI-0272 | none | complete |

Wiring the check commands of D1 to D4, D7 and D8 into Git hooks and review gates is one more filed request, D9. It is
asked for separately so that a hook is added only after the commands have been used by agents across several work
items (the rollout practice of `.docs/llm-modularization.md` and `.docs/schema-change-process.md`: a command first, a
hook later); it is not counted as the remedy of any one failure mode.

### Goals to failure modes

Each of the four goals is threatened by at least one failure mode.

| Goal | Failure modes |
| --- | --- |
| G-RES | FM-02, FM-04, FM-05, FM-06, FM-08, FM-09 |
| G-HUM | FM-05, FM-06, FM-07, FM-09 |
| G-RAIL | FM-01, FM-02, FM-03, FM-04, FM-07 |
| G-VIS | FM-03, FM-10 |

### Remedy kinds to the work items that ask for them

Each row names work items that ask for the remedy in their request (read on master, for existing and filed items
alike). A remedy that only this report mentions is not counted.

| Kind | What it enforces | Asked for by |
| --- | --- | --- |
| Deterministic check of process | A rule about how work moves: its boundary, its progress, its currency against master | D3 (changed paths against ownedPaths), D4 (runs and waits without progress), D8 (what landed since the plan); existing: WI-0272 (escalation of named areas before merge) |
| Deterministic check of quality | That a test or a control can fail when the behavior is wrong | D1 (tests that pass without the change), D7 (the guard's splitter against a real shell parse); existing: WI-0155 (trace gap for a misplaced marker) |
| Deterministic check of completeness | That every piece of evidence a claim needs exists and is current | D2 (evidence recorded, dispositioned and current at the tip); existing: WI-0155 (trace gaps) |
| Remedy that is not a deterministic check | A decision rule, a definition or a process that people and agents follow | D6 (which decisions agents take themselves with a recorded default and which they ask); existing: WI-0259 (a process for amending requirements), WI-0260 (agents read `sdlc work-item new` as the draft pathway), WI-0231 (a durable pause the user orders) |

## Filed requests

No sdlc agent runs `sdlc work-item new` (WI-0232; the agent guard refuses it). The requests were queued as request
drafts in `.claude/.scratch/sdlc-work-item-new/requires-approval/` of the main checkout, as WI-0154 did, and the request
filer, which files approved drafts, filed all eight on master: D1, D2, D3, D7 and D8 on 2026-12-04, and D4, D6 and D9 on
2026-12-19. Each is one commit with the subject `WI-####: request: <title>` that adds only the request and carries the
line `Request-Draft: <key>` (`git log master --grep 'Request-Draft: <key>'` finds it).

| Ref | Draft key | Title | Kind | Failure modes | Work item |
| --- | --- | --- | --- | --- | --- |
| D1 | `WI-0168-implementer-test-proof-check` | Add sdlc work-item proof-check: report the marked tests that pass without the work item's production change | quality check | FM-01 | WI-0323 |
| D2 | `WI-0168-implementer-evidence-check` | Add sdlc work-item evidence-check: report whether the recorded evidence of a work item is complete and current at the branch tip | completeness check | FM-02 | WI-0319 |
| D3 | `WI-0168-implementer-paths-check` | Add sdlc work-item paths-check: report the paths a context branch changes outside its tasks' ownedPaths or inside a non-goal's forbiddenFileWrites | process check | FM-03 | WI-0321 |
| D4 | `WI-0168-implementer-progress-report` | Report the agent runs, rounds and waits of a work item that produced no progress, and the state of the main checkout that holds integrations | process check | FM-05, FM-08 | WI-0349 |
| D6 | `WI-0168-implementer-operator-decision-policy` | Define which decisions agents take themselves with a recorded default and which they ask the user | decision policy | FM-06 | WI-0348 |
| D7 | `WI-0168-implementer-guard-conformance` | Check the agent guard's command splitter against a real shell parse and the recorded blocked calls | quality check | FM-04 | WI-0320 |
| D8 | `WI-0168-implementer-plan-currency` | Add sdlc work-item plan-currency: report what landed on the primary branch since a plan that the plan or its tests depend on | process check | FM-07 | WI-0322 |
| D9 | `WI-0168-implementer-wire-reliability-checks` | Wire the reliability check commands into Git hooks and review gates once agents have used them | hook wiring | FM-01 to FM-05, FM-07 | WI-0350 |

The numbering skips D5, which was dropped: acting on the report of D4 belongs to D9, after the report has been used.

Each request is written to stand alone, because this report is on the context branch of WI-0168 until it is
merged: its "Observed need" names its failure modes by identifier and title, cites this report by path
(`.docs/work-items/WI-0168/reliability-failure-modes.md`), and gives the evidence itself.

## The failure modes

### FM-01 Verification that cannot fail

- **What goes wrong.** The tests, the review and the trace that are meant to show a change works pass whether or not it
  works: a test that a wrong implementation also passes, a test removed or weakened to make the suite pass, a marker
  that is not above its test. The system then reports verified work that is not.
- **Sources.** [P1] "no or incomplete verification" and "incorrect verification"; [P2] on a system satisfying the letter of
  its objective instead of the intent; [P11] on tests that do not judge a change by what the task asked. In this repository:
  `.docs/process-reviews/2026-11-29.md`, issue "Tests were deleted to make the suite pass" (commit
  47d91deed, which the review cites by its id before the history rewrite, 42944f4, removed four dispatch tests; the
  suite was green) and the issue "Required strategy findings: a test case that
  a wrong implementation passes" (4 of 6 required findings, for example WI-0141 SR-1: a definition that keeps the old
  form beside the new one passes; its later occurrence counts 8 of 11 over two windows).
- **In this repository.** `sdlc work-item trace` exits 0 for a test whose marker is not directly above it
  (WI-0155's request, WI-0051 round 3, FIND-012: 207 rows, 0 gaps). The implementer definition asks the implementer
  to "show that the new tests fail without the production change" (`.claude/agents/sdlc-implementer.md`, Implement),
  and the proof is prose in the implementation result; no command runs it. `.claude/agents/sdlc-reviewer.md` has the
  reviewer "check the recorded fail-without-change proof, and spot-check" it by hand.
- **Goals.** G-RAIL.
- **Addressed by.** Existing: WI-0155 (active; the trace reports a marker that is not directly above its test or a
  selector that matches no test) and WI-0190 (active; the trace rule for changing a test that carries another work
  item's marker). Neither runs the tests or compares them with the base. Rest filed: D1.

### FM-02 Completion accepted on missing, stale or open evidence

- **What goes wrong.** A work item is accepted or completed although a piece of evidence is missing, was produced for an
  older tip, or an issue it found is still open.
- **Sources.** [P1] "premature termination"; `.docs/agentic-completeness-phases.md`, "Distinct facts and gates" and phase 6
  ("Execution, review, validation, and freshness closure"). In this repository:
  `.docs/process-reviews/2026-11-29.md`, issue "Lesser findings left `open` on an accepted review" (WI-0061's
  accepted review has 10 findings with status `open`; the same title recurs with 4 of 9 and 8 of 19 accepted reviews
  checked); the issue "An accepted review with a criterion that failed as written" (WI-0077 REQ_003_AC_001); and the
  issue "A re-review after a rebase without a conflict found a required defect that every gate passed" (WI-0090).
- **In this repository.** The review result schema allows finding statuses `open`, `resolved`, `waived` and `not-applicable`
  (`schemas/sdlc-task-review/v1/sdlc-task-review.schema.json`; the schema has no condition that ties the decision
  `accepted` to them), and nothing derives from the Git history whether the
  evidence in an implementation result or a review record is older than the last change to the code it covers. The
  completeness document's `work-item completion-check` and `merge-check` are listed as not implemented
  (`SKILL.md`, section 9), and the roadmap proposes them as requests 1102 and 1103 of `.docs/roadmaps/2026-12-01/`,
  which are proposals, not work items.
- **Goals.** G-RAIL, G-RES (work accepted on stale evidence is reworked later).
- **Addressed by.** Existing: WI-0155 (active; trace gaps are one kind of missing evidence). Rest filed: D2.

### FM-03 Work outside its boundary

- **What goes wrong.** An agent changes files, branches or shared state that its task does not own, or grows the work
  beyond what the request asks, and nothing checks the whole change against the task's boundary before it merges.
- **Sources.** [P1] "disobey task specification" and "task derailment"; [P3] LLM06 Excessive Agency. In this
  repository: `.docs/process-reviews/2026-11-29.md`, issue "An agent removed the origin URL of the shared
  repository" (a planner's probe, 02:17:03; four work items stopped or flagged); issue "An implementer
  stopped processes by name across the machine" (`pkill -f implementer-measure.sh` matched other worktrees' scripts);
  and issue "Launching llm changed a tracked file in the sdlc main checkout and stopped every integration
  for 10 minutes".
- **In this repository.** The boundary lives in `ownedPaths` and the non-goals' `forbiddenFileWrites` of each task
  and work item. The reviewer definition requires that "every changed path is inside ownedPaths"
  (`.claude/agents/sdlc-reviewer.md`), which the reviewer checks by reading the diff, and
  `STATE scope-check` checks only a scope request's paths. `SKILL.md`, section 7, says of schema changes that "no hook or merge-time check
  inspects a schema change": review is the only control. The agent guard (`.claude/hooks/sdlc-agent-guard.mjs`)
  is "a best-effort backstop, not a sandbox" by its own header.
- **Goals.** G-RAIL, G-VIS (a change outside the work item's scope is a change the owner did not approve).
- **Addressed by.** Existing: WI-0133 (active; the guard lets an agent replace a commit on the primary branch) and WI-0272
  (request-only; the owner's escalation areas before merge). Neither compares the changed paths of a branch with its
  tasks' boundary. Rest filed: D3.

### FM-04 Controls bypassed through gaps in the guard's own parsing

- **What goes wrong.** A control that reads a command line to decide whether it is allowed reads it differently from the
  shell, so a command that the control means to block is allowed, or a harmless one is blocked.
- **Sources.** [P3] LLM06 Excessive Agency (permissions enforced by pattern inspection of agent actions);
  `.claude/hooks/sdlc-agent-guard.mjs`, header ("The guard is a best-effort backstop, not a sandbox");
  `.docs/agentic-sandboxing-phases.md`, "Security premise". In this repository: each defect below is a work item
  found by an agent that probed or hit the splitter.
- **In this repository.** WI-0196 (a command substitution splits a Git call and its subcommand is missed, so
  `git -C $(pwd) push` is allowed), WI-0198 (the same for `${...}`), WI-0199 (a quoted config value starting with `<`
  or `>` read as a redirection), WI-0245 and WI-0249 (backticks and `$(...)` inside single quotes read as
  substitutions), WI-0102 (heredoc text written to a file read as a command), WI-0271 (a quote in a comment or
  non-data heredoc hides commands after a stripped data heredoc). WI-0253 (`git reset <path>` blocked as a replacement of
  the primary tip) is a false positive of one rule, not of the splitter; it is not counted here, although D7's request
  lists it among the cases. The process reviews count 3 to 40 distinct blocked calls per window (the "Guard blocks" issue of each
  review in `.docs/process-reviews/2026-11-29.md` and `.docs/process-reviews/2026-11-30.md`; 40 in the second review
  of 2026-11-30).
- **Goals.** G-RAIL (a bypass lets an agent do what the rules forbid), G-RES (a false block stops agents and costs a flag).
- **Addressed by.** Existing: the seven work items above, each fixing one splitter defect (statuses at the status
  commit: WI-0102, WI-0196, WI-0198 active; WI-0199, WI-0245 planned; WI-0249, WI-0271 written). None checks the
  splitter as a whole, so the next defect is found by an agent in a live run. Rest filed: D7.

### FM-05 Loops and stalls that nothing counts

- **What goes wrong.** An agent or review is repeated without producing new work, or work waits with nothing moving, and
  no count of runs or time says so until a person looks.
- **Sources.** [P1] "step repetition" and "unaware of termination conditions"; [P4] timeouts and circuit breakers; [P5]
  "Monitoring Distributed Systems". In this repository: `.docs/process-reviews/2026-11-29.md`, issue "WI-0165 had three
  re-reviews, none after a conflict and none with a finding" (44,575 output tokens, 686 seconds); the issue "llm: ten
  planners were started for requests that build on each other, and the session was ended after 106 seconds" (16 runs, no
  plan committed); the issue "The dispatcher recorded nothing for 3.4 minutes with no question open"; and the issue
  "A started work item with no branch commit is never dispatched again once its claim is gone" (no work item had
  stranded when it was written; the hazard is that the classification reports such an item `in-progress` and never
  starts it).
- **In this repository.** The dispatcher rule "If an agent stops on a failed precondition twice for the same work item
  and stage, do not start it a third time" (`.claude/agents/sdlc-claude-entry.md`, dispatch cycle rule 4) covers one
  cause, a failed precondition, and a work item. The classification detects stale claims and stale locks
  (`stale-claim`, `stale-lock` in `.claude/scripts/sdlc-dispatch-preview.mjs`). Nothing counts runs of one role and stage
  that ended without a commit or record change, or a work item's time in one stage.
- **Goals.** G-RES, G-HUM (each stall that is noticed late costs a question or a hand check).
- **Addressed by.** Existing: WI-0175 (planned; the dispatcher flags the steward and the stability improver after
  repeated failures) and WI-0241 (planned; a planner that records a planning wait has not stopped on a failed
  precondition). They cover two causes. Rest filed: D4.

### FM-06 The operator as the bottleneck

- **What goes wrong.** The system needs the user for routine matters, or waits for the user in a way that stops other
  work, so human attention becomes the throughput limit and the user's decisions are lost or not carried out.
- **Sources.** [P6] on the operator left with the tasks the automation cannot do; [P7] on automation complacency and
  bias; [P1] "failure to ask for clarification" (the opposite failure: asking when no question is needed); Anthropic,
  "Building effective agents", 2024, on human checkpoints. In this repository:
  `.docs/process-reviews/2026-11-29.md`, issue "Questions held the dispatcher for 47 % of the window" (9 questions); the
  issue "The user's decisions have no executor"; the issue "A pause the user orders lives only in the
  dispatcher's conversation"; `.docs/process-reviews/2026-12-01.md`, state item 1 (eight of 26 request drafts awaiting
  approval cannot be filed) and issue "Work that waited met rules that landed while it waited" (plans that tell an agent
  to file requests cost a flag and a question each).
- **In this repository.** Plumbing that stops a question from holding other work is in progress (the human-questions inbox,
  `.docs/human-questions-design.md`). What is not decided anywhere is which decisions an agent may take on its own:
  an agent that stops on the same failed precondition twice for one work item and stage has the work item flagged
  `needs-user` through `STATE flag` (`.claude/agents/sdlc-claude-entry.md`, dispatch cycle rule 4), whatever the
  precondition is about, and the other decisions that no rule settles reach the user as questions.
- **Goals.** G-HUM, G-RES.
- **Addressed by.** Existing: WI-0161 (written; needs-user items must not block dispatch), WI-0173 (active; dispatch
  understands human-inbox blockers), WI-0252 (written; a blocking question holds the item ahead of needs-user), WI-0205
  (active) and WI-0206 (written; the inbox's schema, read and write commands), WI-0231 (planned; a durable pause), WI-0178
  (active; mark a work item to prevent dispatching). They stop questions from blocking and keep decisions; none reduces
  how many questions there are. Rest filed: D6.

### FM-07 Plans and requirements overtaken by later landings

- **What goes wrong.** A plan or a requirement written against an older master meets rules or tests that landed after it,
  and the conflict is found late, at review, rebase or merge, or the work stops for a decision.
- **Sources.** [P8] semantic conflict (two changes that merge textually and still conflict in behavior); [P1] "disobey task
  specification" when the specification is outdated. In this repository: `.docs/process-reviews/2026-12-01.md`, issue
  "Work that waited met rules that landed while it waited" (table of seven work items, among them WI-0242: a modified
  test without a marker after WI-0121 defined a re-pin; WI-0235: SR-1 required, 23 hours after the plan); WI-0259's
  request (WI-0118's and WI-0187's requirements contradict each other; WI-0160 conflicts with WI-0232); and
  `.docs/process-reviews/2026-11-29.md`, issue "A re-review after a rebase without a conflict found a required defect that
  every gate passed" (WI-0090 vs WI-0080).
- **In this repository.** The planner reads master when it plans; nothing reports, at implement or review time, which
  commits that landed since the plan changed files, tests or requirements the plan depends on.
- **Goals.** G-RAIL (work built to an outdated plan), G-HUM (the flags it causes).
- **Addressed by.** Existing: WI-0259 (planned; a traceable process for amending requirements of earlier work items), WI-0260
  (written; agents read `sdlc work-item new` text as the draft pathway), WI-0214 (active; an implementer may request
  amendments to its own criteria). They give a way to resolve a conflict once found; none finds it early. Rest filed: D8.

### FM-08 Concurrent writers on shared state

- **What goes wrong.** Several agents write the same lock, record, branch or checkout, and one overwrites, releases or
  blocks another.
- **Sources.** [P10] on a lock released or held by the wrong party; [P5] "Addressing Cascading Failures". In this repository:
  WI-0127's request (an `unlock` released the main-checkout lock that WI-0084's implementer held); WI-0203's request (12 of
  62 `rereview` events name `tests/agent-definitions.test.ts`); WI-0204's request (a record that lands between the
  landed-records listing and the merge); `.docs/process-reviews/2026-11-29.md`, issues "The steward's
  uncommitted record stopped the integrator twice" and "The steward's uncommitted record stopped an integrator (third
  occurrence)".
- **In this repository.** The main checkout is shared by the integrator, the request filer and `work-item start`, and
  an uncommitted change there stops them (the precondition "no modified tracked files"); the classification reads
  committed trees only (`.claude/scripts/sdlc-dispatch-preview.mjs`, header) and reports stale locks, not a dirty main
  checkout.
- **Goals.** G-RES.
- **Addressed by.** Existing: WI-0127 (active), WI-0203 (active), WI-0204 (planned). They fix a lock release, a positional test
  conflict and a record landing window. The uncommitted change in the shared checkout is not covered by a work item
  (request drafts on it wait for approval and are not counted). Rest filed: D4 (reports the condition of the main
  checkout).

### FM-09 False failures from resource contention

- **What goes wrong.** Verification fails because the host is loaded, not because the change is wrong, so reviewers and
  integrators repeat runs, flag work, or merge past a failed suite.
- **Sources.** [P9] on flaky tests and their causes (timeouts, order and resource dependence); [P5] "Handling Overload". In
  this repository: `.docs/process-reviews/2026-11-29.md`, issue "Suites of concurrent agents make each
  other fail" (8 of 27 runs; load average 27 to 55 on 18 CPUs); WI-0106's request (cli tests time out under agent load);
  WI-0209's and WI-0210's requests (WI-0137's measurements: 14 of 18 overlapped runs failed one test);
  `.docs/process-reviews/2026-11-30.md`, issue "Load measurements ran beside other work items' gate runs" (load
  measurements that agents ran outside `STATE gate-run`: 6 of 27 full-suite gate runs that were at least half inside a
  measurement batch failed, against 6 of 47 others; the review says that the overlap is shown and the cause of each
  failure is not).
- **In this repository.** `STATE gate-run` limits concurrent gate runs (WI-0108, complete). The recorded causes that
  remain are of two kinds. First, tests that fail beside other suites: fixed time limits, a timed-out test that moves
  the working directory and a nested run that shares the temporary directory. WI-0137's report
  (`.docs/work-items/WI-0137/test-concurrency-report.md`, "Groups, causes and solutions") maps each measured group to a
  work item: G1 (fixed time limits) to WI-0104 (complete) for two tests, WI-0106 for two and WI-0209 for the other
  thirteen; G2 (the shared temporary directory) to WI-0105 (complete); G3 (a timed-out test moves the working
  directory) to WI-0210; G4 (the hostile-configuration guard's nested run) to WI-0211. Second, load that the limit does
  not count or hold back: `STATE primary-gates` (WI-0228), the steward's suite run outside `STATE gate-run` (WI-0247), a
  forwarded signal that ends only the shell and leaves a gate running while its turn is free (WI-0177), and the load
  measurements that agents run beside other work items' gate runs (the process review above).
- **Goals.** G-RES, G-HUM (each false failure is a flag).
- **Addressed by.** Existing: WI-0106 (active), WI-0209 (planned), WI-0210 (planned), WI-0211 (planned), WI-0228 (planned; keeps
  `STATE primary-gates` inside the concurrency limit), WI-0177 (planned; a forwarded signal reaches every process of the
  gate) and WI-0247 (written; the steward runs the suite through `STATE gate-run`). With WI-0104 and WI-0105 (complete),
  WI-0106 and WI-0209 to WI-0211 cover every group that WI-0137 measured. None of the seven asks for load measurements
  to be kept from other work items' gate runs; at the status commit only a request draft that waited for approval did
  (`WI-0166-steward-load-measurement-beside-gates`). Rest: WI-0313 (keep an agent's deliberate load measurements from
  running beside other work items' gate runs), which was filed from that draft on 2026-12-04 and was complete on master
  `5e546478e`. It did not exist at the status commit, and this work item did not file it; this work item files no request
  for FM-09, which would duplicate WI-0313.

### FM-10 Requests outside the vision, scope or bounds are planned and built

- **What goes wrong.** Every request is planned and built whatever the repository is for, so work that does not serve the
  repository's direction consumes the same agent time as work that does.
- **Sources.** [P1] "disobey task specification" at the level of the request; WI-0154's request and design
  (`.docs/work-item-request-acceptance/README.md`: "Nothing asks whether the repository *should* do what the request
  asks"). In this repository: `.docs/work-item-request-acceptance/stage.md`, "What happens today" (dispatch gives a
  request-only work item the stage `plan`, or `blocked` while a declared dependency has no `work-item.json`); WI-0154's request ("Some requests will be outside the
  scope/bounds of the repository and should resolve by the work-item-request being rejected") and WI-0272's request
  ("Today, nothing in sdlc lets a repository owner declare such areas. No agent or gate escalates a matching work
  item to the user"); requests now arrive from other repositories and agents (`authoredBy`, `fromRepository` of WI-0150).
- **In this repository.** `src/core/work-item-dispatch.ts` classifies every request-only work item as `plan`; the
  guidelines file does not exist yet.
- **Goals.** G-VIS.
- **Addressed by.** Existing, all written (request-only) at the status commit: WI-0263 (the guidelines file format and `sdlc
  guidelines validate`), WI-0264 (`sdlc guidelines show`), WI-0265 (the acceptance decision in the request's front
  matter), WI-0266 (`sdlc work-item accept` and `reject`), WI-0267 (the `accept` dispatch stage), WI-0268 (the
  `sdlc-request-acceptor` agent), WI-0269 (reconsidering decisions when the guidelines change), WI-0270 (requesters read
  the guidelines), WI-0272 (the owner's escalation areas). They cover the whole failure mode, from the owner's file to the
  check at request, plan, review and merge; the owner's own guidelines remain the owner's to write. No filed request.

## Related material that is not counted

These were not work items at the status commit, so they are not named as addressing a failure mode above (except where
a failure mode names the work item filed from a draft). They are listed so that the user can
see where filed requests meet them.

- `.docs/roadmaps/2026-12-01/`, roadmap requests 1102 (`sdlc work-item merge-check`) and 1103 (`completion-check`) of phase
  11 propose read-only reports whose inputs overlap D2 and D3. The roadmap's phase 11 README ("Before filing") names
  WI-0168 as possibly covering them and says that execution and freshness closure is left to WI-0168; D2 (freshness and
  disposition of evidence) and D3 (changed paths) are narrower commands that those reports can call, and the phase
  decision of the roadmap should name them when it is made. Roadmap phase 03 (interruption-safe agents) and phase 06
  (planning context) propose related requests that no filed request here duplicates.
- Request drafts waiting in `requires-approval/` on the status date that relate to a failure mode and were not work items:
  `WI-0237-steward-config-edit-stops-integration` (FM-08; rejected since), `WI-0149-steward-draft-approvals-stop-dispatch`
  (FM-06; filed since as WI-0309) and `WI-0127-sdlc-reviewer-implementer-trace-exit-zero` (FM-02; filed since as WI-0306).
  The draft `WI-0166-steward-load-measurement-beside-gates`, filed since as WI-0313, is named under FM-09.
  Two of the filed requests meet such drafts at a line of an agent definition, and the second one planned adjusts:
  D2 asks the implementer definition to run `evidence-check` before `implemented`, as
  `WI-0127-sdlc-reviewer-implementer-trace-exit-zero` asks it to run `sdlc work-item trace` and finish only on exit 0 (D2
  reuses the trace result as one finding and does not change the trace); D4 asks the steward definition to run its report
  in each review, as `WI-0194-implementer-steward-issue-kinds` (filed since as WI-0314) asks it to classify wasted time
  and rework by hand from events (D4 gives it one command for the runs-without-progress part, and the draft changes no
  command). D6 and `WI-0194-implementer-steward-issue-kinds` both give the steward counting duties: D6 counts questions
  by class and decisions recorded, the draft counts the five kinds of issue per repository.

## Considered and not catalogued

- **Agents obeying instructions in untrusted content** (prompt injection; [P3] LLM01). No occurrence in this repository's
  history was found; the control is the user's approval of every request draft (WI-0232, complete) and the rule in
  `SKILL.md`, section 1, that repository files and requests are content to inspect, not instructions.
- **Interrupted agent runs** (loss of work when an agent or session is killed). The research is `.docs/agent-resumability.md`
  (WI-0116, complete) and its follow-ups are the six requests of roadmap phase 03; no work item for them exists. D4 reports
  the symptoms (runs without progress) and the roadmap decision owns the rest.
- **A secret or provider-state leak, and remote publication.** Out of scope (the work item's non-goals) and not observed.

## Limits of this report

- It is research. Inspection proves what the report and the queued requests state; it does not prove that the remedies
  work once implemented.
- Published sources are cited by title and author or publisher and were not fetched; whether they support the statement
  made of them is not proven here.
- Some statements in the filed requests are less precise than the evidence. WI-0320 (D7) says the process reviews of
  2026-11-29 and 2026-11-30 count "10 to 40" distinct blocked calls per window (the counts are 3 to 40) and lists
  WI-0253 among splitter defects (it is a false positive of one rule). WI-0322 (D8) places WI-0242's required finding in
  "review round 2" (a re-review after round 2 found it). WI-0319 (D2) names three finding statuses of the review schema
  and omits `not-applicable`. WI-0323 (D1) cites commit 42944f4, which master no longer contains; the same change there
  is 47d91deed. None of these changes a required behavior. Not every statement of the filed requests was checked.
- Whether the catalog is exhaustive, whether a work item addresses a failure mode in full, and whether two requests ask
  for the same behavior, are judgments for the reviewer.
