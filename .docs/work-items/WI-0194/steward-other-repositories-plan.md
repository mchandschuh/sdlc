# Plan: the steward reviews the sdlc process and its usage in other repositories

Work item: WI-0194. This plan describes what the sdlc-steward does today for a repository other than the
sdlc repository (a consumer repository), how it is to review the process and the usage of sdlc there, and
the work items that implement the changes. It changes nothing itself.

Work-item statuses read from master at commit `2244f17e30bef708a6879457c49a5915058f1b32`. Section 5 says what
changed after it.

Paths are relative to the root of the sdlc repository. Sections 1 and 2 describe the files at commit
`2244f17e30bef708a6879457c49a5915058f1b32`: "today" in this plan, and each "Already asked" statement of
section 2, means those files; section 5 names what has changed them since.
`STATE` is `.claude/scripts/sdlc-orchestrator-state.mjs`.

## 1. What the steward does today for another repository

### 1.1 When, and with what prompt, it is started

- Each repository runs its own orchestrator session. `scripts/launch.mjs` starts it for one repository, and
  `.claude/scripts/sdlc-dispatch-preview.mjs` (`classifyRepository`) classifies that repository only.
- At every launch, `scripts/launch.mjs` (the steward baseline block after the `entry-started` event) runs
  `STATE steward-baseline --repository <root>`. When the repository has no steward state yet, this records
  every work item already complete as covered (`'steward-baseline'` in `STATE`), so the first review does
  not cover the whole history. Without a baseline, the classification reports the attention entry
  `steward-baseline-missing` and never starts the steward (`sdlc-dispatch-preview.mjs`, the block under
  "Steward: due after `stewardEvery` work items").
- The steward is due when at least `stewardEvery` work items completed on the primary branch are not in the
  repository's covered list. The default is 5 (`DEFAULT_CONFIG.stewardEvery` in
  `.claude/scripts/sdlc-orchestrator-lib.mjs`); `launch.mjs --steward-every` and the configuration files
  change it (`scripts/launch.mjs`, option list).
- It is started only while no steward lock is held and no claim on `steward` exists. Its prompt has four
  lines: `Repository: <root>`, `Primary branch: <branch>`, `Stage: steward`, and
  `Completed since the last review: <IDs>` (`sdlc-dispatch-preview.mjs`, the `start.push` for
  `workItemId: 'steward'`).
- One steward runs at a time across every repository: the steward lock lives in the Git common directory of
  the sdlc repository, whatever repository asks for it (`lockDirectory` in `sdlc-orchestrator-lib.mjs`;
  `.claude/agents/sdlc-steward.md`, "Exclusive lock").
- The agent definitions are shared: `scripts/install.mjs` links `~/.claude/agents` to the sdlc checkout's
  `.claude/agents/` (`installAgents`), so a consumer's session starts the same
  `.claude/agents/sdlc-steward.md`.

### 1.2 Which repositories and which evidence it reads

- `.claude/agents/sdlc-steward.md`, "Evidence", asks for evidence "since the last review recorded in
  `~/.sdlc/steward/state.json`, from every repository that uses sdlc": each repository's event log
  `<git-common-dir>/sdlc-orchestrator/events.jsonl`, strategy-review findings, review results,
  implementation results, commit bodies, gate behavior, and Claude Code transcripts under
  `~/.claude/projects/`.
- The definition does not say how to find "every repository that uses sdlc". It does not name the
  `repositories` registry of `~/.sdlc/config.json`, which `scripts/install.mjs` maintains (the WI-0138
  comment above its registry function), or any other list.
- The evidence window is one time for all repositories: `reviewedAt` in `~/.sdlc/steward/state.json`.
  `STATE steward-reviewed` sets it for a review of the sdlc repository, and for a review of a consumer when
  that file exists (`'steward-reviewed'` in `STATE`; section 1.3).
- Token and duration figures per agent run exist for any repository: `STATE usage --repository <path>`
  builds them from that repository's subagent transcripts (`.claude/scripts/sdlc-run-usage.mjs`, header
  comment; `usage` in `STATE`). The steward definition does not mention this command.
- The event log records claims and releases (`claim`, `release`, `release-ended`), locks (`lock`,
  `lock-refused`, `unlock`), needs-user flags (`flag`, `clear`), handoffs, re-reviews, planning results and
  waits, scope requests and their resolution, gate runs with wait and run times (`gate-start`, `gate-end`),
  primary-gate results, merge-as-is decisions, session start and stop, and every tool call a guard blocked
  (`guard-block`, written by `.claude/hooks/sdlc-agent-guard.mjs`): the `logEvent` calls of `STATE`.
- In practice the process reviews read other repositories by hand: `.docs/process-reviews/2026-11-28.md`
  and the first eight reviews in `2026-11-29.md` name the sdlc repository as "the only repository with an
  orchestrator event log"; the later reviews in `2026-11-29.md` name one, then two, other repositories that have
  one, and `.docs/process-reviews/2026-11-30.md` names the two as having no event since an earlier review. No
  review has a section per repository.

### 1.3 Where it records the review and the work items it covered

- The process review is written and committed in the sdlc repository, `.docs/process-reviews/<date>.md`,
  whatever repository the prompt names (`.claude/agents/sdlc-steward.md`, "Record"). Apart from new request
  drafts (next bullet) and files in the temporary directory outside any repository, the guard lets the steward's
  Write and Edit tools write only under `.claude/agents`, `.claude/hooks`, `.claude/scripts` and
  `.docs/process-reviews` of the sdlc repository (`STEWARD_PATHS` and `checkWrite` in
  `.claude/hooks/sdlc-agent-guard.mjs`), and the definition has it commit nothing in a consumer ("Record").
- Request drafts it writes go to `.claude/.scratch/sdlc-work-item-new/requires-approval/` of the sdlc
  repository, with `fromRepository` naming the repository where the need was observed
  (`.claude/agents/sdlc-steward.md`, "File sdlc improvement requests"; request drafts in
  `sdlc-orchestrator-lib.mjs`).
- Coverage: `STATE steward-reviewed --repository <the repository in the prompt> --work-item <ID> ...`
  adds the prompt's work items to that repository's steward state. For a consumer this is
  `<git-common-dir>/sdlc-orchestrator/steward.json`, `{ covered }`; for the sdlc repository it is
  `~/.sdlc/steward/state.json`, `{ reviewedAt, covered }` (`stewardStateFile` in
  `sdlc-orchestrator-lib.mjs`). For a consumer, `steward-reviewed` also sets `reviewedAt` in
  `~/.sdlc/steward/state.json` when that file exists (`'steward-reviewed'` in `STATE`).

### 1.4 What it lacks to review the process and the usage of another repository

- L1. No list of the repositories to review. "Every repository that uses sdlc" is not defined
  (`.claude/agents/sdlc-steward.md`, "Evidence"); the registry in `~/.sdlc/config.json` is not named, and
  `scripts/install.mjs` can register a linked worktree as if it were a separate repository (open work item
  WI-0257).
- L2. No evidence of how a repository uses sdlc. The definition does not name a consumer's binding
  (`.sdlc/version.json` and the entry scripts under `.sdlc/scripts/`, written by `scripts/install.mjs`,
  `PIN_PATH` and `BINDING_PATHS`) or `STATE usage --repository`. It names the repository's own orchestrator
  file `.claude/sdlc-orchestrator.json` (`REPOSITORY_CONFIG_PATH` in `sdlc-orchestrator-lib.mjs`), which can
  replace the gates and caps, only as the user's file that the steward never edits, not as evidence to read.
- L3. No rule for the kinds of issue in section 2. The definition names wasted tokens, slowdown and wasted
  time nowhere; for human input and rework it does not use those terms, and names only some events and
  transcript entries to read and some of them to count (section 2 gives the details).
- L4. Coverage and evidence window disagree. The review reads every repository since one global
  `reviewedAt`, but records coverage only for "every work item named in your prompt", of the repository in
  the prompt (`.claude/agents/sdlc-steward.md`, "Record"; `'steward-reviewed'` in `STATE` takes one
  `--repository`). The completed work items of the other repositories it read stay uncovered, so their own
  steward runs cover them again later.
- L5. No per-repository record. The definition's "Record" section asks for issues, edits, drafts, watch
  items and proposals, but for no section per repository; the process reviews under
  `.docs/process-reviews/` name the repositories read in one free-text line ("Repository reviewed:"). A
  reader cannot tell which repositories were read, over which window, and with what result.
- L6. No run outcome. Token figures exist per run, but nothing records whether a run's work was kept
  (accepted, merged) or thrown away (changes requested, flagged, stale, restarted). The request of WI-0239
  says the same: `sdlc-run-usage.mjs` "keeps no history, has no outcome, and covers one repository at a
  time". So wasted tokens and wasted time can only be estimated by hand.

## 2. The kinds of issue, in another repository

Each kind is identified the same way in every repository reviewed, the sdlc repository included. The
evidence named is about the sdlc process only: the steward never quotes or describes a repository's own
content, as the definition's privacy rule already requires for transcripts.

How a finding becomes a change in the sdlc product repository is the same for every kind:

- R1. The steward classifies the finding as the definition already asks: agent-definition defect, sdlc
  code defect, missing sdlc capability, or repository convention.
- R2. An agent-definition defect is fixed by the steward in `.claude/agents/` of the sdlc repository, as
  today. An sdlc code defect or a missing capability becomes one request draft for the sdlc repository whose
  `fromRepository` is the repository where it was observed, and whose Observed need gives the event-log
  entries or work items there.
- R3. The same issue seen in several repositories is one draft that names each repository and its count;
  an issue seen only in a consumer counts as an sdlc defect when the sdlc tooling caused it (a guard block,
  a gate rule, a classification), not that repository's own content.
- R4. A repository convention of a consumer (for example its gates or caps in its own
  `.claude/sdlc-orchestrator.json`) is a proposal to the user in the process review: the steward never
  writes in a consumer.

### 2.1 Things that require human input

- Evidence in another repository: `flag` and `clear` events of its event log and their reasons; merge-as-is
  decisions (`merge-as-is`); scope requests that went to the user (`scope-resolve` with a rejection);
  request drafts with `fromRepository` naming it that the user approved or rejected; user corrections in
  the transcripts of its sessions.
- How to identify it: count needs-user occurrences per work item and stage, and classify each as one that
  needed a person's decision or one the process caused (a precondition the process could have checked, a
  stop an agent definition should have avoided).
- Already asked in the sdlc repository: partly. `.claude/agents/sdlc-steward.md`, "Evidence", lists
  needs-user flags among the events and "user corrections" in transcripts, but asks for no classification
  and no count of needs-user occurrences.
- To a product change: a process-caused stop is an sdlc defect or missing capability (R2, R3).

### 2.2 Rework

- Evidence in another repository: strategy-review and review rounds per work item (committed records under
  `.docs/work-items/<ID>/strategy-review/` and the review tasks), `planning` events whose status is
  `revise-requested` or `upgrade-requested` (`PLANNING_STATUSES` in `STATE`), `handoff` and `rereview`
  events, `scope-request` events, claims of the same work item and stage after a release, and test cases
  added during implementation.
- How to identify it: count rounds beyond the first, planning revisions and upgrades, handoffs and
  re-reviews per work item, and group the required findings that caused them by cause.
- Already asked in the sdlc repository: yes, in part. The definition asks to count "upgrade requests,
  strategy and review rounds per work item" and says that required findings recurring across work items
  point at a planner-definition defect; it does not ask to group rework by cause or to count handoffs and
  re-reviews.
- To a product change: a cause that recurs across work items or repositories is an agent-definition defect
  or an sdlc defect (R2, R3).

### 2.3 Slowdown

- Evidence in another repository: `gate-end` events (`waitMs` and `runMs`), `lock-refused` events, claim to
  release times per stage, work items classified `blocked` or waiting, stale claims released by
  `release-ended`, and the `durationMs` of runs in `STATE usage --repository <path>`.
- How to identify it: compare the time each stage takes, and the waits on gate turns, locks and blocked
  dependencies, with the same stages in the other repositories; name the stages whose waits exceed their
  work.
- Already asked in the sdlc repository: no. The definition asks to count stale claims and locks, but not to
  measure time spent or waited.
- To a product change: a wait caused by a cap, a lock, a gate limit or the classification is an sdlc code
  defect or missing capability (R2); a cap a repository set in its own file is a proposal (R4).

### 2.4 Wasted tokens

- Evidence in another repository: the token counts per run of `STATE usage --repository <path>`, joined by
  work item, stage and round with the outcome the event log and the committed records show (a round that
  requested changes, a flagged or restarted run, a run released as stale).
- How to identify it: sum the tokens of runs whose work was not kept, per stage, agent and model.
- Already asked in the sdlc repository: no. The definition mentions neither tokens nor `STATE usage`.
- To a product change: a stage or agent whose discarded runs cost the most is a candidate for an
  agent-definition or classification change (R2). Lasting, deterministic run outcomes and costs across
  repositories (L6) are designed by WI-0239; until they exist, the join is made by hand and the process
  review says so.

### 2.5 Wasted time

- Evidence in another repository: runs that ended without progress (an agent that stopped on a failed
  precondition, a claim released as stale, a gate rerun after a timing failure), repeated `guard-block`
  events for the same rule, and duplicate work (two work items or drafts asking for the same change).
- How to identify it: count those runs and their durations (`STATE usage --repository`) per cause.
- Already asked in the sdlc repository: partly. The definition asks for repeated blocks, retries and
  "unproven" and "limitations" sections, but not for the time they cost.
- To a product change: a guard rule that blocks correct work, or a precondition dispatch could have
  checked, is an sdlc defect (R2, R3).

## 3. Changes, in implementation order

| Order | Change | Lack | Implemented by |
| --- | --- | --- | --- |
| C1 | `scripts/install.mjs`, run in a linked worktree, registers the repository's main checkout (or nothing when that entry exists), never the worktree path, so new registry entries name repositories, not worktrees. | L1 | WI-0257 (existing) |
| C2 | The steward definition names the repositories to review: the repository in the prompt and every entry of the registry whose directory exists, one review per Git common directory, so a missing directory or a linked-worktree entry that earlier installs wrote is skipped. It names the evidence it reads in each, consumer usage included (binding pin against the sdlc version, the repository's own orchestrator file, `STATE usage --repository`); requires one section per repository in the process review with its evidence window and result; and records coverage with `STATE steward-reviewed` for every repository whose evidence it read. | L1, L2, L4, L5 | WI-0315 (filed by WI-0194) |
| C3 | The steward definition names the five kinds of section 2 with their evidence and identification rule for every repository reviewed, sdlc included, and the routing rules R1 to R4; the process review reports each kind per repository with counts. | L3 | WI-0314 (filed by WI-0194) |
| C4 | A lasting, deterministic record of each agent run's outcome, tokens and time across repositories, which the steward reads to count wasted tokens and wasted time: the design. | L6 | WI-0239 (existing) |

Order: C1 first, because C2 reads the registry; C2 does not wait for it, because it skips worktree entries
itself. C3 builds on the per-repository sections of C2. C4 is independent of C2 and C3: C3 works without
it, counting sections 2.4 and 2.5 by hand. Building the store that C4 designs is not a change of this plan;
WI-0239 leaves that to WI-0181's follow-up. WI-0239's request asks its design to say which steward sees
what, "a consumer steward its own repository, the sdlc steward all of them". C2 does not settle that design
question for stored metrics: it covers the evidence that exists today, and one steward runs at a time across
all repositories (section 1.1), so it reads all of them whichever repository's session started it.

### Relation to other open work items

- WI-0110 (active) adds the sdlc-stability-improver, which reviews one repository's completed work items
  for slowdown, rework, unneeded work and needs-user stops and files deterministic remedies, and leaves the
  steward unchanged (its non-goal `steward-unchanged`). C2 and C3 change only the steward: its view across
  every repository, its per-repository record, and its own agent-definition edits. Neither filed work item
  adds or changes the stability improver.
- WI-0175 (flagging the steward after repeated failures) and WI-0247 (the steward's suite run through
  `STATE gate-run`) change how the steward is run, not what it reviews; they are not part of this plan.
- WI-0260 says how an agent reads an instruction to file with `sdlc work-item new`: as a request draft that
  the user approves and the request filer files (WI-0232). The filed work items of this plan were queued
  that way.

## 4. Filed work items

Each filed work item was created as a request-only work item on master by the request filer, on 2026-12-04, from
a request draft that the user approved. Its filing commit carries the line `Request-Draft: <key>`
(`.claude/scripts/sdlc-request-filer.mjs`, header comment), so
`git log master --grep 'Request-Draft: <key>'` finds it.

| Change | Work item | Filing commit | Draft key |
| --- | --- | --- | --- |
| C2 | WI-0315 | `f817d71a0` | `WI-0194-implementer-steward-repositories-evidence` |
| C3 | WI-0314 | `406aa2906` | `WI-0194-implementer-steward-issue-kinds` |

## 5. Status after the recorded commit

Read from master at commit `99fd1c2f5a880f0752640d7170403b1e5f1a0d12` on 2026-12-28.

| Change | Work item | State on master |
| --- | --- | --- |
| C1 | WI-0257 | Abandoned on 2026-12-28 (`a341420bd`). WI-0281 delivers the behavior of C1; see below. |
| C2 | WI-0315 | Complete, merged 2026-12-17 (`4782b40e2`). |
| C3 | WI-0314 | Complete, merged 2026-12-17 (`9b0da7333`). |
| C4 | WI-0239 | Complete, merged 2026-12-02 (`5e56d4612`): `.docs/metrics/agent-metrics-design.md`. |

C1 needs no new work item. WI-0281 (complete, merged 2026-12-03, `1bd47d4fc`) moved registration to
`~/.sdlc/registry.json`. Its criterion `WI-0281_REQ_004_AC_001` includes: "Run in a linked worktree, it registers
the main checkout's root under the repository's id and no root is the worktree path." The test
`WI-0281-10000000_TC-IDENTITY-WORKTREE` in `tests/repository-registry.test.ts` asserts it. So the registry that
sections 1.2 and 1.4 place in `~/.sdlc/config.json` is now `~/.sdlc/registry.json`; the steward definition on
master reads the list with `sdlc repository list --json`.

Sections 1 and 2 are not rewritten for these landings: they record what the plan started from. Since WI-0315 and
WI-0314, `.claude/agents/sdlc-steward.md` on master names the repositories a review reads, the usage evidence to
read in each, coverage and a section for each repository, and the five kinds of issue. So the lacks L1 to L5 and
the "Already asked" statements of section 2 no longer describe master. L6 remains: WI-0239 wrote a design, and the
steward definition on master still says that no lasting run outcome exists.
