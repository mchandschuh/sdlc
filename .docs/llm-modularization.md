# Modularizing AI/LLM usage in the sdlc workflow

This document reviews the sdlc workflow as it runs today, from request intake to merge, and identifies
how sections of it can be automated without Claude agents. It is a design note written by WI-0113. It
changes nothing and implements none of its proposals.

## Status of the commands named here

- A command marked **(exists)** is registered in the sdlc CLI or the orchestrator scripts on the branch
  this document was written on; it was checked against `node ./bin/cli.js --help`, the help of each
  command group, and the usage comments of `.claude/scripts/`.
- A command, option, or request bundle marked **(proposed)** does not exist. It is a proposal in this
  document and nothing more. Every proposed name carries that mark where it appears.
- `STATE` stands for `node .claude/scripts/sdlc-orchestrator-state.mjs` in the sdlc repository, as in the
  agent definitions.
- Nothing here files, plans, or changes a work item. Each proposal would go through intake and planning
  like any other request.

## Goals

The request names three goals. Each proposal below names the ones it serves:

| Goal | Meaning |
| --- | --- |
| **T** | Lower token usage. |
| **D** | More of the process is deterministic: code decides, an LLM does not. |
| **C** | Fewer tool calls: several inference tool calls are combined into one process-oriented call. |

## Sources

- Agent definitions: `.claude/agents/sdlc-claude-entry.md`, `sdlc-planner.md`, `sdlc-strategy-reviewer.md`,
  `sdlc-implementer.md`, `sdlc-scope-request-reviewer.md`, `sdlc-reviewer.md`, `sdlc-integrator.md`,
  `sdlc-steward.md`, and `sdlc-advisor.md`.
- Scripts: `scripts/launch.mjs`, `scripts/git_hooks.mjs`, `.claude/hooks/sdlc-agent-guard.mjs`, and
  `.claude/scripts/sdlc-dispatch-preview.mjs`, `sdlc-dispatch-watch.mjs`, `sdlc-orchestrator-state.mjs`,
  `sdlc-orchestrator-lib.mjs`, `sdlc-run-usage.mjs`, and `sdlc-status.mjs`.
- The CLI help of `sdlc`, `sdlc work-item`, `sdlc task`, `sdlc hook`, and the commands named below.
- Evidence of what works and what it costs: the process reviews in `.docs/process-reviews/`, mostly the
  first and ninth reviews of 2026-11-29. Their numbers come from the subagent transcripts and the
  orchestrator event log.
- The harness: `README.md` and `SKILL.md` of `~/src/github/llm`, read and not changed.

## 1. The current workflow

`node <sdlc>/scripts/launch.mjs` checks the installation, writes the effective configuration
(`<git-common-dir>/sdlc-orchestrator/config.json`), takes the entry lock, and runs
`claude --agent sdlc-claude-entry`. That session, the dispatcher, starts the other agents. The default
configuration in `sdlc-orchestrator-lib.mjs` caps concurrent agents per type, limits strategy rounds and
review rounds, names the gates (`yarn typecheck`, `yarn build`, `yarn test`), and names the advisor model.

Every agent is a Claude Code agent: sonnet for the dispatcher, the planner (opus when it
requests the upgrade), the strategy reviewer, the implementer, the reviewer, the scope-request reviewer, and
the integrator, and `fable` for the steward. Each loads the sdlc skill (`SKILL.md`) and its own definition,
and runs under the agent guard (`sdlc-agent-guard.mjs <role>`), which blocks writes and Git operations its
role may not make.

The workflow has these portions. "Working" means the process-review evidence, or the design of the step
where the reviews give no numbers, shows it doing its job; the reason is given for each.

### P1. Request intake

- **Who:** no agent. The user files requests; the reviewer (lesser findings), the integrator and the
  implementer (sdlc defects), and the steward (process improvements) also file them.
- **Runs:** `sdlc work-item new` (exists) and `sdlc work-item new edit` (exists); the filing agents check
  for duplicates first with `sdlc work-item list` (exists).
- **Working:** yes, by design. The command allocates the identifier, writes the front-matter request, and
  commits only that file to `master` with an isolated index (`git commit-tree`) and a compare-and-swap
  ref update (`git update-ref` with the old tip), so it needs no inference and no checkout switch. Because
  it does not run `git commit`, the pre-commit hook does not run on it; `work-item list` and
  `work-item summary` check the request document when they read it.
- **Not working well:** the duplicate check before filing is done by hand by each filing agent: at least
  `work-item list`, and for the steward a search of every request and `work-item.json`, which is many tool
  calls per filing.

### P2. Dispatch

- **Who:** `sdlc-claude-entry`, the main session.
- **Runs:** `sdlc-dispatch-preview.mjs` (the classification: every work item's stage, the agents to start
  with their full prompts, caps, claims, and locks already applied); `sdlc-dispatch-watch.mjs` under the
  Monitor tool; `sdlc-orchestrator-state.mjs` `claim`, `release`, `event`, `flag`, `clear`, and `unlock`;
  the Agent tool to start each agent in the background; AskUserQuestion for `needs-user` items.
  `sdlc-status.mjs` shows the running agents to the user.
- **Working:** the classification, yes. It reads work-item facts only from committed Git objects, so
  uncommitted edits never change them, and the dispatcher decides nothing the classification does not:
  it copies each `start` entry's prompt verbatim. The claims file survives a restart or a compaction. The
  ninth review found no agent started without a claim (watch item W38).
- **Not working well:** questions to the user stop all dispatching. In the ninth review's window, nine
  questions held the dispatcher for 47 % of the time, and 45 of 127 agent results waited for an answer
  (issue 1 of that review). The cause is structural: one LLM session both dispatches and asks.
- **Note:** `sdlc work-item dispatch` (exists) classifies work items, but into fewer stages than the
  preview script (no `strategy-review`, `plan-revise`, `plan-integrate`, `scope-request-review`, `resume`,
  or `steward`, and no `start` list). The entry definition still names the preview script as its only
  source.

### P3. Scoping (complexity tier)

- **Who:** `sdlc-planner`, section "1. Scope first".
- **Runs:** reading the request and the code it touches; `STATE planning --status drafting --tier <tier>`,
  or `--status upgrade-requested --tier high`, which makes the classification start a planner on the
  upgrade model (opus) in its place.
- **Working:** partly. Every planner records a tier, and the tier sets its budget and effort. But the
  tier lives only in the orchestrator state, so it is lost when the plan merges (issue 6 of the first
  review), and the upgrade criteria fire for most work items: the ninth review counts 13 of 20 planned work
  items that asked for the upgrade, and in its window the 17 upgraded planner runs used 71 % of the
  planners' output tokens. The first run that only asks for the upgrade costs 1,420 to 3,585 output
  tokens, and the upgraded run reads the request and the code again.

### P4. Planning

- **Who:** `sdlc-planner`.
- **Runs:** `git worktree add -b <ID>-planning`; reads of the request, the code it touches, every other
  open work item on the primary branch (for `dependsOn`), and the most recently completed work item of the
  same kind; a scratch script for `request.sha256`; hand-written `work-item.json`, test-strategy,
  implementation, and review task records; `sdlc work-item validate` (exists); one commit
  `<ID>: docs(planning): ...`.
- **Working:** yes for correctness: the records validate before they are committed, the planning branch
  keeps unreviewed plans off `master`, and the proportion rules made plans cheaper (WI-0067, routine: 42,144
  output tokens in one 5-minute run, accepted in round 1).
- **Not working well:** cost. In the first review of 2026-11-29, planning plus strategy review used more
  output tokens than implementation for every work item that reached implementation (for example WI-0063:
  270,857 against 58,670). Much of what the planner writes is mechanical: identifiers, the digest, task
  envelopes, governance blocks, validation procedures, and the review task, which follow fixed patterns.

### P5. Strategy review

- **Who:** `sdlc-strategy-reviewer`.
- **Runs:** `git log -1` to confirm the reviewed commit; reads of the records and every cited source file;
  `sdlc ref resolve` (exists); one record `strategy-review/round-<n>.json` and one commit. A `revise`
  verdict sends the plan back (stage `plan-revise`) to a fresh planner.
- **Working:** yes. Rounds are bounded (`strategyRounds`), the record names the commit it reviewed so a
  stale verdict is never used, and the planner may decline out-of-proportion findings
  (`STATE planning --status findings-declined`). Checklist items 4 (groundedness) and 7 (identity and
  references) are mechanical checks that `sdlc work-item validate` partly makes already.

### P6. Plan integration

- **Who:** `sdlc-integrator`, stage `plan-integrate`.
- **Runs:** `STATE lock --name integrator`, `STATE overlap`, `git merge --no-ff <ID>-planning` in the main
  checkout, `sdlc work-item validate` (exists), `git worktree remove`, `git branch -d`, `git worktree
  prune`, `STATE clear --key planning`, `STATE unlock`.
- **Working:** yes. Every step is a fixed check or a fixed Git command, and a conflict is always a flag,
  never a judgment call. Integrator runs are among the cheapest agent runs: 29 runs used 112,502 output
  tokens in the first review's period, under 4,000 per run.

### P7. Start

- **Who:** `sdlc-implementer`, section "Start".
- **Runs:** `STATE lock --name main-checkout`, `sdlc work-item start --json` (exists), `STATE unlock`.
- **Working:** yes. Start commits the `active` status with a compare-and-swap, creates the branch and the
  worktree, and rolls back on failure. Four implementers started at once in the ninth review's window got
  the lock within 2 seconds each.
- **Note:** the implementer definition says the lock is needed because `work-item start` switches the main
  checkout's branch. The command's help says it never switches the checkout it runs in; it does commit to
  the merge target that the main checkout has checked out.

### P8. Implementation

- **Who:** `sdlc-implementer`, stages `implement`, `resume`, and `rework`.
- **Runs:** `sdlc task linearize` (exists); source and test edits; every command `STATE gates` prints;
  `sdlc work-item validate` (exists); `sdlc hook precommit testCase` (exists); `sdlc work-item trace`
  (exists); `git rebase <primary>` when the branch needs what landed; `STATE scope-request`, `STATE flag`,
  `STATE rereview`, and `STATE clear --key handoff` as the stage needs; one commit per task.
- **Working:** yes. Tests carry `SDLC-TEST-CASE` markers that the pre-commit hook checks, a fail-without-
  change proof is recorded, and work outside ownedPaths goes through a scope request instead of being
  done silently.
- **Cost:** the largest single sink in the first review's period (25 runs, 1,319,006 output tokens, 200
  million cache-read input tokens), which is expected: this is the work.

### P9. Scope-request review

- **Who:** `sdlc-scope-request-reviewer`.
- **Runs:** `STATE scope-check` (the deterministic checks again), reads of the work item, task, and failing
  test, an edit adding exactly the requested paths to both ownedPaths lists, `sdlc work-item validate`
  (exists), one commit, and `STATE scope-resolve --decision approved|rejected`.
- **Working:** yes. The deterministic checks (repository-relative, not owned, not forbidden) run before
  any judgment, and approvals are fast: 21 seconds (WI-0060) and 81 seconds (WI-0098).

### P10. Review

- **Who:** `sdlc-reviewer`.
- **Runs:** the full test suite with machine-readable results; `sdlc work-item trace` (exists); every
  command `STATE gates` prints; `sdlc work-item validate` (exists); `sdlc work-item merge-check` only
  if the build registers it (it does not: the definitions name it ahead of the command); reads of the
  diff and the changed code; `sdlc work-item new` (exists) for lesser findings worth filing; one commit
  recording the review, which sets the records `complete` when no `high` finding remains. A `Re-review:`
  line in the prompt makes it check files the primary branch also changed, then
  `STATE clear --key rereview`.
- **Working:** yes for first reviews: the reviewer runs the suite itself and never accepts a recorded
  result, and the trace gate is a command.
- **Not working well:** re-reviews. In the first review's period, 10 re-reviews used 282,263 output
  tokens, three quarters of what 10 first reviews used, and rarely found anything (issue 4 of that review).
  A re-review is triggered by file-level overlap with whatever landed on the primary branch.

### P11. Integration

- **Who:** `sdlc-integrator`, stage `integrate`.
- **Runs:** `STATE lock --name integrator`; `git rebase <primary>` in the work item's worktree; the
  re-review check (`git diff --name-only`, then `STATE rereview` when files overlap); every command `STATE
  gates` prints; `sdlc work-item validate` (exists); `sdlc hook precommit testCase` (exists);
  `git merge --no-ff` in the main checkout; a rebuild of the main checkout in the sdlc repository; the full
  suite on the primary branch; the cleanup steps of P6; `STATE handoff` or `STATE flag` when a conflict
  needs real work or a decision.
- **Working:** yes. Every landing is a `--no-ff` merge, the cleanup is confirmed, and a conflict is
  resolved once, handed to an implementer, or flagged. Apart from conflict resolution, every step is
  fixed; the guard's comment says its merge rules are temporary until agents merge through a deterministic
  `sdlc work-item merge` (proposed).
- **Not working well:** when the suite fails under load in files the work item does not change,
  integrators run it once more, a rule no definition states yet (proposal P18, new in the eighth review
  and carried by the ninth).

### P12. Escalation

- **Who:** no dispatched agent. Agents consult the advisor model that `launch.mjs` passes with `--advisor`
  (configuration `advisor`, `fable` by default). `sdlc-advisor.md` is still present, but the dispatcher's
  Agent tool does not list it, and `launch.mjs` warns that the advisor model replaced it.
- **Runs:** no script or sdlc command: the consulting agent's advisor call, which sees that agent's
  conversation.
- **Working:** yes. Consultations are rare and bounded by each definition (for example once per stage for
  the integrator).

### P13. Process review (after merge)

- **Who:** `sdlc-steward`, started when `stewardEvery` work items completed since the last review.
- **Runs:** reads of the event log `<git-common-dir>/sdlc-orchestrator/events.jsonl`, strategy-review and
  review records, implementation results, commit bodies, and transcripts with `grep` and `jq`; edits to agent
  definitions, the guard, and scripts; `sdlc work-item new` (exists) for requests; `STATE steward-reviewed`
  (exists); one process-review record.
- **Working:** yes. It finds recurring defects with counts. It is also expensive to read: the review
  record of 2026-11-29 holds nine reviews and over 3,000 lines, and each review recomputes its tables by
  hand from the event log and transcripts.

### Across all portions: hooks and guard

The Git hooks (`scripts/git_hooks.mjs`: `pre-commit`, `post-merge`, `pre-push` dispatch to sdlc) validate
every staged work item, enforce branch rules and test-case markers, and check release tags on push. The
agent guard parses each Git command and blocks what a role may not do. Both are deterministic and working;
they stay as they are, and every proposal below relies on them to check what a non-agent step commits.

## 2. What the harness in ~/src/github/llm provides

Every inference step that this document moves off a Claude agent runs through the harness instead:

- **Request bundles.** `llm req <name>` runs a named request from a configured request directory: a prompt,
  a parameters schema, and defaults. The layered `config.json` can name several directories
  (`requestsDirectory`, `requestDirectories`), so sdlc can keep its own bundles. This document proposes
  `.llm/requests/<name>/` in the sdlc repository (proposed; the directory does not exist).
- **Library calls.** `completeRequest({ requestName, parameters })` runs the same bundle from Node code, so
  an sdlc command can make an inference call without a shell.
- **Structured output.** With an `outputSchema`, the reply is validated against a JSON schema; the claude
  provider passes it as `--json-schema`. sdlc code can then write records from a validated object instead
  of a model writing files.
- **Providers.** The default `claude` provider runs `claude -p` non-interactively with the `sonnet` model,
  `--tools ""` (built-in tools disabled), `--safe-mode`, and no saved session; the model is a request
  setting. `openrouter` is the other provider. A completion times out after 10 minutes by default.
- **Caller-defined tools.** Tools passed in `toolOptions.tools` run in the caller, in rounds bounded by
  `maxRounds` and `maxCalls`.
- **Response envelope.** `--format=full` returns status, output, counters, and errors.

What it does not do: it has no Git, file-system, or test-running access of its own. With built-in tools
disabled, an inference step sees only what its request carries. That is the reason for the proposals'
shape: deterministic sdlc code gathers the context, makes **one** structured call, validates the reply,
and writes and commits the records. One call replaces the dozens of Read, Grep, and Bash calls an agent
makes to gather the same context and write the same files (goal C).

## 3. Proposals per portion

Each portion either gets a proposal or a reason to stay as it is. "Runs instead" names what runs each
inference step that would no longer run as a Claude agent.

| Portion | Proposal | Goals | Runs instead |
| --- | --- | --- | --- |
| P1 Intake | Keep `work-item new` (exists). After its commit, start `sdlc work-item plan` (proposed) in the background. Add a duplicate finder (C14) so filing agents make one call instead of a search. | T, C, D | Duplicate finder: deterministic candidates, then one optional `llm req work-item-similar` (proposed) call. |
| P2 Dispatch | Replace the LLM dispatcher with a deterministic dispatcher process (C9): classify, claim, start, release, log. Questions become records the user answers with commands, so a question no longer stops dispatching. | T, D, C | No inference: the dispatcher decides nothing today that the classification does not decide. |
| P3 Scoping | `sdlc work-item scope` (proposed, C2): mechanical tier criteria in code, the rest in one call, result committed. Removes the first planner run that only asks for the upgrade, and the second reading of the code. | T, D, C | `llm req work-item-scope` (proposed) on a cheaper model. |
| P4 Planning | `sdlc work-item plan` (proposed, C1) replaces `sdlc-planner`: a pipeline of a context pack, two structured calls, and deterministic record assembly, validation, and commit. | T, D, C | `llm req work-item-requirements` and `llm req work-item-test-strategy` (proposed). |
| P5 Strategy review | Mechanical checklist items in code (C7a); the judgment items in one call; the round record written and committed by code. `plan-revise` reruns C1 with the findings as input. | T, D, C | `llm req work-item-strategy-review` (proposed). |
| P6 Plan integration | `sdlc work-item merge --planning` (proposed, C8): every step is already fixed; a conflict flags the item. | T, D, C | No inference. |
| P7 Start | The dispatcher process runs `sdlc work-item start` (exists) under the main-checkout lock before it starts the implementer, so the implementer starts in its worktree. | C, D | No inference. |
| P8 Implementation | Stays a Claude agent (reason below). Around it: a context pack (C3) as its first read, and `sdlc work-item gates` (proposed, C10) to run and record every gate in one call. | T, C, D | Stays a Claude agent. |
| P9 Scope-request review | The judgment of each path in one call (C11); approval applied by code: both ownedPaths lists, validation, commit, and resolve. | T, D, C | `llm req scope-request-review` (proposed) on a cheaper model. |
| P10 Review | Trace gate, suite, and gates in code (exists, plus C10); the code-review judgment in one call per round (C12); the review record and status changes written by code (C13). A re-review asks only about the overlapping hunks. | T, D, C | `llm req work-item-code-review` (proposed). |
| P11 Integration | `sdlc work-item merge` (proposed, C8): rebase, re-review check, gates, merge, rebuild, suite, cleanup. A conflict goes to an implementer, as today. | T, D, C | No inference; conflicts are resolved by a Claude implementer, as today. |
| P12 Escalation | Stays as it is. | | Stays: consultations are rare, need the full conversation, and already cost one call. |
| P13 Process review | `STATE metrics` (proposed, C15) produces the counts the steward recomputes by hand; the steward keeps the judgment and the edits. | T, C, D | Stays a Claude agent for judgment and edits to definitions. |

Reasons and details:

- **P2.** The dispatcher definition forbids it from deciding anything: it claims, starts, releases, logs,
  and asks. None of this needs a model. A long-lived Node process (for example run by `launch.mjs`) can loop
  on `classifyRepository`, claim with the state script, and start each agent with `claude --agent <name>`
  and the entry's prompt, as `launch.mjs` already starts the entry session. Questions for the user become
  `needs-user` records that `sdlc-status.mjs` shows, answered with the existing `STATE clear`, `release`,
  and `unlock` commands. The entry session's own turns, one per Monitor line, completion, and cron prompt,
  over an ever longer conversation, disappear (T). Before this, the classification itself needs one home:
  `sdlc work-item dispatch` (exists) covers fewer stages than the preview script it is meant to replace.
- **P8.** Implementation needs many turns of editing, running tests, reading failures, and fixing them.
  The harness's claude provider disables built-in tools, and whether its caller-defined tool loop can carry
  a code change with tests is unproven. So the implementer stays a Claude agent for now. What changes is
  what surrounds it: it receives its context in one pack instead of reading the definition, the skill, the
  records, and the code piece by piece, and the gates and their recording become one command. Work items
  that change only documentation or records could run on a cheaper model.
- **P10.** The reviewer's independence holds: the review call is a different request from the
  implementation, with its own prompt, and it sees the diff and the records, not the implementer's
  reasoning. Running the suite and the trace gate is already deterministic and moves into code; what stays
  inference is judging the code against the requirements and non-goals, which is one structured call with
  the diff, the requirements, the strategy, and the trace report as input. For re-reviews, code can first
  narrow the question to the hunks both work items changed, instead of starting a full review on any file
  overlap.
- **P12.** The advisor is consulted when an agent is stuck, with that agent's conversation; it is not a
  workflow step to automate.

## 4. The modular components

Each component does one task. "Kind" is deterministic code or an inference step. For an inference step,
"Cheaper model" says whether a model cheaper than today's agent (sonnet; opus for upgraded planners) could
do it. Every component is **(proposed)** unless it says (exists).

| ID | Component | Single task | Kind | Cheaper model | Replaces |
| --- | --- | --- | --- | --- | --- |
| C1 | `sdlc work-item plan --work-item <ID>` (proposed; the request's alternative name is `sdlc work-item expand`) | Turn a written request into a validated, committed plan on its planning branch, by running C2, C3, C4, C5, and C6 in order. Invoked automatically in the background after `sdlc work-item new`. | Deterministic driver of inference steps | Not itself inference; see C2, C4, and C5 for its inference steps | `sdlc-planner` |
| C2 | `sdlc work-item scope --work-item <ID>` (proposed) | Complexity analysis and scoping: the tier with the criteria that apply, the scope and non-goals, likely owned paths, and candidate dependencies; commits the result to the planning branch. | Inference step, with the mechanical criteria (the request names a schema, hook, or guard path) in code | Yes: classification against fixed criteria, with the context supplied | Planner section "1. Scope first" and the upgrade-request run |
| C3 | `sdlc work-item context --work-item <ID> --stage <stage>` (proposed) | Gather, as one JSON document, what a stage needs: the request, the records, the files the request names, the most recently completed work item of the same kind, and other open work items' ownedPaths and status. | Deterministic | Not inference | The Read, Grep, and Glob calls each agent makes to orient |
| C4 | `llm req work-item-requirements` (proposed bundle) | From the request and C2's scope, write the requirements and acceptance criteria, each traced to a sentence of the request. | Inference step | Yes for `routine` and `moderate` tiers; today's model for `high` | Planner step 3 |
| C5 | `llm req work-item-test-strategy` (proposed bundle) | From the requirements and C3's test-file pattern, write test cases with coverage, within the tier's budget. | Inference step | Yes for `routine`; today's model for `moderate` and `high` | Planner step 4 |
| C6 | Record assembler, inside C1 (proposed) | Write `work-item.json`, the digest, canonical identifiers, task envelopes, governance, validation procedures, and the review task from C4 and C5 and fixed templates; run `sdlc work-item validate` (exists); commit. | Deterministic | Not inference | Planner steps 3 to 6 and section 4, for their mechanical parts |
| C7 | `llm req work-item-strategy-review` (proposed bundle), with C7a: mechanical checks in `sdlc work-item validate` (exists) extended (proposed) to checklist items 4 and 7 | Judge coverage, negative cases, proportion, and determinism (checklist items 1, 2, 3, 5, 6, 8) and return the findings record; code writes `round-<n>.json` and commits. | Inference step plus deterministic checks | Yes for `routine` plans; today's model for `high` | `sdlc-strategy-reviewer` |
| C8 | `sdlc work-item merge --work-item <ID> [--planning]` (proposed) | Land a branch: the integrator's steps for `plan-integrate` or `integrate`, including the re-review check, gates, `--no-ff` merge, rebuild, suite, and confirmed cleanup; a conflict hands off or flags. | Deterministic | Not inference | `sdlc-integrator` except conflict resolution |
| C9 | Dispatcher process, `sdlc dispatch run` (proposed) | Classify, claim, start agents and commands, release claims, log events, and list questions for the user. | Deterministic | Not inference | `sdlc-claude-entry` |
| C10 | `sdlc work-item gates --work-item <ID>` (proposed) | Run every command `STATE gates` prints, `sdlc work-item validate`, and `sdlc hook precommit testCase`, and print one JSON result with exit codes and test counts, ready for a `verification.tests` entry. | Deterministic | Not inference | The gate steps of the implementer, reviewer, and integrator |
| C11 | `llm req scope-request-review` (proposed bundle), with the approval applied by an extended `STATE scope-resolve --decision approved` (proposed) | Judge each requested path (needed, minimal, in scope, overlaps acceptable); code applies an approval to both ownedPaths lists, validates, commits, and resolves. | Inference step plus deterministic apply | Yes | `sdlc-scope-request-reviewer` |
| C12 | `llm req work-item-code-review` (proposed bundle) | Judge the diff against requirements, acceptance criteria, non-goals, and the test strategy, given the trace report and gate results; return findings with priorities. | Inference step | Today's model for code changes; a cheaper one for documentation-only or record-only work items | The judgment part of `sdlc-reviewer` |
| C13 | `sdlc work-item record-review --work-item <ID>` (proposed) | Write the review result from C12's findings and C10's results, set the statuses `complete` or leave them for rework, and commit with the review task's subject. | Deterministic | Not inference | The recording part of `sdlc-reviewer` |
| C14 | `sdlc work-item similar --title <title>` (proposed), with an optional `llm req work-item-similar` (proposed bundle) | Find existing requests and work items that may duplicate a new one: candidates by text match in code, then optionally one call to rank them. | Deterministic, with an optional inference step | Yes | The hand search before every filing |
| C15 | `STATE metrics` (proposed) | Count, from the event log and `STATE usage` (exists), the numbers every process review tabulates: runs, minutes, and tokens per agent type and work item, rounds, re-reviews, flags, questions, and guard blocks. | Deterministic | Not inference | The steward's hand tabulation |
| C16 | `sdlc-implementer` (exists) | Change code and tests for one work item, with markers and a recorded result. | Inference (Claude agent, multi-turn) | Only for documentation-only or record-only work items | Stays |

How the request's two examples fit together:

- `sdlc work-item new` (exists) commits the request. A background start of
  `sdlc work-item plan --work-item <ID>` (proposed) follows it; the dispatcher process (C9) is the
  fallback that starts plans for requests filed while nothing was running.
- `sdlc work-item plan` (proposed) creates or reuses the planning worktree, runs `sdlc work-item scope`
  (proposed) first and commits its result, so a later step or a later run reads the tier instead of
  recomputing it. It then runs C3, C4, C5, and C6, and its commit goes to strategy review (C7) as a plan
  does today. A validation failure is fed back to the failing call once; a second failure flags the item.
- Because each step commits or validates its output, the hooks keep checking everything a non-agent step
  writes, and a run interrupted between steps resumes from what is committed.

## 5. Suggested order

The proposals can be adopted independently. An order that keeps each step small and observable:

1. Deterministic components first, because they need no harness integration: C10, C15, C3, then C8 and
   C9. New gates follow the repository's rollout practice: the command first, then use by the agents over
   several work items, then any hook wiring in its own work item.
2. Then the bundle location (`.llm/requests/` (proposed)) and a first, small inference component that is
   easy to judge: C2, `sdlc work-item scope` (proposed), or C11.
3. Then C1 with C4 to C6, replacing `sdlc-planner`, and C7, replacing `sdlc-strategy-reviewer`.
4. Last, C12 and C13 for review, once the earlier components have shown what a single structured call can
   judge reliably.

Related open work items (not changed by this document): WI-0098 (active) is to record complexity
ratings in `work-item.json`, which C2 would produce; WI-0116 (planned) is to improve the resumability of
Claude agents, which C1's per-step commits would address for planning.
