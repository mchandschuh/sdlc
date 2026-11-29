# Agent resumability

Research for WI-0116: what happens when the sdlc Claude agents are killed, what a later agent picks up, whether
the interrupted conversation can be rehydrated so that token caching applies, and which approach to adopt.

- Part 1 describes the code at the WI-0116 start commit `fdaf69e` (`.claude/agents/`, `.claude/scripts/`,
  `scripts/launch.mjs`). It is existing behavior.
- Parts 2 to 4 evaluate and recommend. **Every change named there is a proposal.** Nothing in this document is
  adopted, and no agent definition, script, schema, command, or hook changes with it.
- Other work items named here (WI-0099, WI-0111, WI-0124) are planned or active on their own; they are not
  existing behavior either.

## Sources

Every statement about Claude Code or prompt caching names one of these keys. A point that no source supports is
marked **unverified**.

| Key | Source |
| --- | --- |
| CODE | The repository files named in the statement, at `fdaf69e`. |
| HELP | `claude --help` of Claude Code 2.1.332 (`claude --version`), run with a temporary `HOME`. |
| D-SUB | Claude Code docs, "Create custom subagents", sections "Resume subagents" and "Supported frontmatter fields": `https://code.claude.com/docs/en/sub-agents.md`, fetched 2026-11-29. |
| D-SESS | Claude Code docs, "Manage sessions", section "What a resumed session restores": `https://code.claude.com/docs/en/sessions.md`, fetched 2026-11-29. |
| D-CC-CACHE | Claude Code docs, "How Claude Code uses prompt caching": `https://code.claude.com/docs/en/prompt-caching.md`, fetched 2026-11-29. |
| D-CLI | Claude Code docs, "CLI reference", section "System prompt flags in resumed conversations": `https://code.claude.com/docs/en/cli-reference.md`, fetched 2026-11-29. |
| D-API-CACHE | Claude API docs, "Prompt caching" (lifetime, pricing, minimum length, invalidation, isolation): `https://platform.claude.com/docs/en/build-with-claude/prompt-caching`, fetched 2026-11-29. |
| E1 | Experiment: `sdlc-orchestrator-state.mjs usage` over this repository's subagent transcripts, then a read-only script that reads only `message.usage` of the assistant entries; recorded in the WI-0116 implementation result. |
| E2 | Experiment: the `entry-started`, `entry-stopped`, `claim`, `release` and `agent-finished` events of `<git-common-dir>/sdlc-orchestrator/events.jsonl`; recorded in the implementation result. |
| E3 | Experiment: `strings` of the installed Claude Code 2.1.332 binary. These are message texts, not documentation; a point that rests only on E3 is **unverified**. |
| E4 | Experiment: `sdlc-dispatch-preview.mjs --repository <WI-0116 worktree>` while WI-0116 was being implemented. |

No kill-and-resume of a live agent was reproduced. A temporary `HOME` has no credentials, and the work item
forbids using the user's `HOME` configuration, so every Claude Code behavior below is documented (D-*) or
inferred, not observed. E1 reads the existing subagent transcripts under `~/.claude/projects/` read-only, as the
`usage` command does: they are records of past runs, not configuration, and only usage numbers, timestamps,
prompt headers and the key names of their metadata files are read.

## 1. Today: from a kill to the next agent

### 1.1 How a claim is recorded

- The dispatcher (`sdlc-claude-entry`) runs the classification, `sdlc-dispatch-preview.mjs`, and takes each
  `start` entry in order. For each one it first runs `sdlc-orchestrator-state.mjs claim --work-item <ID>
  --stage <stage> --agent <agent> [--round <n>]`. Then it starts the agent in the background with the Agent
  tool, passing "exactly the entry's `prompt` with nothing added or removed" (CODE: `sdlc-claude-entry.md`).
- `claim` writes `<git-common-dir>/sdlc-orchestrator/claims/<ID>.json` with `workItemId`, `stage`, `agent`,
  `round` when given, `entryPid` and `at`, and appends a `claim` event. If the file exists, it prints the
  holder and exits 2. The steward's claim uses the identifier `steward` (CODE: `sdlc-orchestrator-state.mjs`,
  `claim`).
- `entryPid` is the pid in `entry.lock/owner.json`. That is the pid of the `launch.mjs` process, not of
  `claude` (CODE: `scripts/launch.mjs`, `takeEntryLock`; `sdlc-orchestrator-lib.mjs`, `entryOwner`). A claim
  made without an entry session has `entryPid: null`.
- A claim records no agent id, no Claude Code session id, and no pid of the agent. It is written before the
  agent starts.
- When an agent finishes, "whatever the outcome", the dispatcher releases the claim (`release --work-item <ID>`)
  and logs `agent-finished` (CODE: `sdlc-claude-entry.md`, Dispatch cycle step 3). "The claims file, not your
  memory, is the record of what is running."

### 1.2 What a kill ends

- **The dispatcher session.** `launch.mjs` spawns `claude --agent sdlc-claude-entry` as its child. It ignores
  SIGINT itself (the terminal delivers Ctrl+C to the child too) and forwards SIGTERM and SIGHUP to the child as
  SIGTERM. When the child exits, it removes `entry.lock`, logs `entry-stopped`, and exits (CODE:
  `scripts/launch.mjs`). The agents run as background subagents inside that `claude` process. A background
  subagent "that ended with the previous process" shows up in a resumed transcript "as a note that it didn't
  finish" (D-SESS). So every running agent ends with the session, and nobody releases its claim.
- **`launch.mjs` itself, killed without running its exit handler** (for example SIGKILL). `entry.lock` stays
  with a dead pid. The next launch refuses and says: "Agents it started are no longer running, but their claims
  and locks remain and will be raised as needs-user in the new session. Rerun with --take-over to replace the
  lock." (CODE: `scripts/launch.mjs`, `takeEntryLock`).
- **One agent, while the dispatcher lives.** The dispatcher releases the claim when it is notified that the
  agent finished. The claim holds no agent identity and its `entryPid` stays alive, so if no completion
  notification arrives, nothing in the sdlc code can tell a running agent from an ended one: the item stays
  claimed. Whether Claude Code always notifies the parent when a background subagent ends abnormally is
  **unverified**.

### 1.3 How a stale claim is found and released

- A claim or lock record is stale when its `entryPid` is an integer and either that process is not alive, or a
  different entry session now holds the repository. A record with `entryPid: null` is never stale (CODE:
  `sdlc-orchestrator-lib.mjs`, `isStale`). After a kill, every claim of the ended session is stale once
  `launch.mjs` has exited.
- In the classification (CODE: `sdlc-dispatch-preview.mjs`, `classify`):
  - A work item whose claim is stale gets stage `needs-user`, with the reason "stale claim: `<agent>`
    (`<stage>`) was started `<at>` by an entry session that is gone". If the item also carries a `needsUser`
    flag, the flag's reason replaces it, and the stale claim is not named.
  - A stale claim whose work item is not listed in `items` (the `steward` claim, or a completed item) becomes
    an `attention` entry of kind `stale-claim` with stage `needs-user`.
  - A claimed item, stale or not, is never a start candidate. Every claim, stale ones included, counts toward
    its role's cap in `running`. So stale implementer claims can keep every implementer slot full until they
    are released.
  - Locks: the integrator lock becomes a `stale-lock` attention entry when it is stale, or when an entry lock
    exists and no live integrator claim does. While it exists, no integrator is started. The main-checkout lock
    becomes one when it is stale or at least 15 minutes old. The steward lock becomes one when it was taken from
    this repository and is stale.
- Nothing releases a stale claim automatically on this branch. The dispatcher asks the user (AskUserQuestion)
  about every `needs-user` item and attention entry. On the answer it runs `release --work-item <ID>`, which
  deletes the claim file and logs `release`, or `unlock --name <lock>` (CODE: `sdlc-claude-entry.md`, "Ask the
  user"). WI-0124 (planned, not on this branch) would release the claims of an ended session at launch without
  asking.

### 1.4 How the stage is chosen afterwards

Once released, the item is classified like any unclaimed item. Its facts come only from committed Git objects
(the primary branch, `<ID>-planning`, the context branch) and from the orchestrator state (`items/<ID>.json`:
`planning`, `handoff`, `scopeRequest`, `reReview`, `needsUser`). Worktrees are never read, so uncommitted work
never changes the stage (CODE: `sdlc-dispatch-preview.mjs`, header comment, `classifyPlanning`,
`classifyBranch`, `classify`). In particular:

- A context branch with commits beyond the primary branch whose implementation task is not `implemented` is
  `in-progress`, and becomes `resume` when no claim exists.
- A work item that is `active` on the primary branch with no context-branch commits is `in-progress`, with or
  without a live claim. With a stale claim it is `needs-user`, like every stale claim (section 1.3), so the user
  is asked once. Once the claim is released it is `in-progress` with no claim: never in `start`, and never asked
  about again. Observation O1 below covers this.
- Everything else is decided as on a first dispatch: by planning branch commits and strategy-review round files,
  review records and review rounds, task statuses, and item-state keys.

### 1.5 What the agent started after the release receives

- **Its prompt.** `buildPrompt` gives `Repository`, `Primary branch`, `Work item`, `Stage`, and as the state
  requires `Round`, `Re-review`, `Planning branch` (every `plan*` and `strategy-review` stage), `Commit`,
  `Record`, `Scope: upgraded`, `Tier`, `Declined findings`, `Findings round`, the scope-request lines, or
  `Reason`. It is the same prompt a first dispatch in that state gets. It says nothing about the interrupted
  run: no marker that a run was interrupted, no earlier agent, claim, or transcript (CODE:
  `sdlc-dispatch-preview.mjs`, `buildPrompt`). Only the stage name `resume` implies a predecessor, and only for
  the implementer. The same stage also follows an approved scope request.
- **The committed records** on the branches, and the orchestrator state above.
- **The worktree and its uncommitted changes.** No sdlc step removes a planning or context worktree except the
  integrator's cleanup after a merge (CODE: `sdlc-integrator.md`). Modified, staged, and untracked files, and a
  rebase or merge in progress, stay as the kill left them.
- **Scratch files** under `.claude/.scratch/<ID>/` in that worktree. "Other agents working on the same
  worktree can read it" and must "never change or delete another agent's files" (CODE: scratch section of the
  planner, strategy-reviewer, implementer, reviewer, scope-request-reviewer and integrator definitions). No
  definition says whether an earlier instance of the same role counts as another agent. The steward's definition
  has no scratch section, and the steward works in the sdlc repository's checkout, not in a work-item worktree
  (CODE: `sdlc-steward.md`).
- Not given: the interrupted agent's conversation. Its transcript stays on disk under
  `~/.claude/projects/<project>/<session>/subagents/agent-<agentId>.jsonl` (D-SUB). No agent definition tells a
  later agent of the same work item to read its predecessor's transcript. Two parts of sdlc read transcripts:
  the read-only `usage` command, for token counts (CODE: `sdlc-run-usage.mjs`), and the steward, which reads
  them, subagent transcripts included, as evidence of process problems and may extract only evidence about the
  sdlc process (CODE: `sdlc-steward.md`).

### 1.6 Per stage: what the next agent does with the interrupted work

The eleven stages an agent can be claimed for are the keys of `ROLE_OF_STAGE` (CODE:
`sdlc-dispatch-preview.mjs`). For each one: where the interrupted agent's work becomes durable, the stage chosen
after the release, what the next agent receives, and what its definition tells it about the interrupted work.
Every prompt starts with `Repository`, `Primary branch`, `Work item` and `Stage`; the steward's prompt is built
separately, with `Repository`, `Primary branch`, `Stage: steward` and `Completed since the last review` (CODE:
`buildPrompt`, `classify`). The checkout column names where the agent works. Where it names a planning or
context worktree, the agent also finds that worktree's scratch directory `.claude/.scratch/<ID>/` and whatever
the earlier agent left in it. The integrator uses the one in the planning or context worktree, because the main
checkout has none (CODE: scratch sections of the planner, strategy-reviewer, implementer, reviewer,
scope-request-reviewer and integrator definitions). The steward row has no scratch directory: its definition
has no scratch section, and it works in the sdlc repository's checkout.

| Stage (agent) | Work becomes durable | Stage after the release | Prompt lines beyond the common ones; checkout | What the definition says about the interrupted run's work |
| --- | --- | --- | --- | --- |
| `plan` (planner) | `planning --status drafting` or `upgrade-requested` (item state, through `sdlc-orchestrator-state.mjs`); one planning commit at the end, on `<ID>-planning`. | No planning commit: `plan` again; with `upgrade-requested` recorded, `plan` on the upgrade model. Planning committed: `strategy-review`. | `Planning branch`; `Scope: upgraded` on the upgrade model. The planning worktree `../<repo>-<ID>-planning` if it exists, with the earlier planner's uncommitted files and scratch files. | Section 2: if the branch exists, add or reuse its worktree "and read what is already committed there: you are resuming". Nothing about uncommitted or staged files in the planning worktree, or scratch files; section 1 still scopes the item again before anything is written. |
| `plan-revise` (planner) | `planning --status drafting` first; the planning commit is replaced with `git reset --soft <merge-base>` and a new commit. | Findings round with no new commit: `plan-revise` again, same round. Killed between the reset and the commit: the branch is no longer ahead, so `plan`. User send-back (`Reason`): see O2. | `Round`, `Planning branch`, `Tier` when recorded, and `Record` with `Findings round`, or `Reason`. The planning worktree, possibly with staged files from a reset. | "You are a fresh instance." Nothing about an earlier instance's uncommitted or staged changes. |
| `strategy-review` (strategy reviewer) | One commit of `strategy-review/round-<n>.json`. | Not committed: `strategy-review`, same round and commit. Committed: the next stage. | `Round`, `Planning branch`, `Commit`, `Tier` when recorded. The planning worktree, possibly with an uncommitted `round-<n>.json`. | Nothing. Its precondition requires that `round-<n>.json` "does not exist yet", without saying whether an uncommitted file left by the earlier instance counts (O3). |
| `implement` (implementer) | `sdlc work-item start` commits `status: active` to the primary branch and creates the branch and worktree; then one commit per task, with the result recorded as each task progresses. | Before start: `implement`. After start, before the first branch commit: `in-progress`, never dispatched (O1). After a branch commit: `resume`, or `review` once the task is `implemented`. | None. The main checkout until `work-item start` creates the context worktree. | The implement stage requires a branch with no commits beyond the primary branch. The Resume section (below) covers the later states. |
| `resume` (implementer) | Task commits; the result is recorded as each task progresses. | `resume` again; `review` if the task reached `implemented`; `scope-request-review` if a scope request was recorded. | None. The context worktree with the earlier instance's uncommitted changes and scratch files. | Resume section: "You are a fresh instance continuing an interrupted one." Read the task records, `git log <primary>..HEAD` and `git status`. "Uncommitted changes in the worktree are the previous instance's unfinished work: read them, keep what is correct, and finish. Do not start over, and do not discard work you have not read." |
| `rework` (implementer) | Commits; a handed-off rebase and its `rereview` and `clear --key handoff`. | `rework` again, same round, until a commit touches the implementation task after the review; with a handoff, until `handoff` is cleared. | `Round` and `Record` (the review task, or the handoff brief). The context worktree, possibly mid-rebase. | "You are a fresh instance." Nothing about an earlier rework instance's uncommitted changes or a rebase it left in progress, beyond the general rebase give-up commands. |
| `review` (reviewer) | One review commit; lesser findings filed with `sdlc work-item new`, which commits to the primary branch at once; `clear --key rereview` after a re-review. | `review` again, same round (rounds are counted from commits). A re-review request stands until a review commit exists on top of its tip. | `Round`; `Re-review` naming the shared files when one is recorded. The context worktree, possibly with the earlier reviewer's uncommitted record edits. | Nothing. Uncommitted status edits left in task records or `work-item.json` by the earlier reviewer are not mentioned. Filed requests are already on the primary branch, and the reviewer checks for duplicates before filing. |
| `scope-request-review` (scope-request reviewer) | One commit of the task record's ownedPaths, then `scope-resolve`. | `scope-request-review` while the request is open. | `Branch`, `Task`, `Requested by`, `Requested paths`, `Reason`. The context worktree. | Explicit: if `scope-check` exits 3 only because every path is already owned, "an earlier reviewer committed the approval and stopped before resolving": confirm with `git log` and go to Approve step 4. |
| `plan-integrate` (integrator) | Integrator lock; the no-fast-forward landing in the main checkout; cleanup; `clear --key planning`. | The stale integrator lock blocks every integrator start until the user unlocks it. Not landed: `plan-integrate` again. Landed: the plan is on the primary branch, so `implement`, or `blocked` while a dependency is not complete; the planning branch and worktree stay if cleanup did not run. | `Round`, `Planning branch`, `Commit`, and `Declined findings` when the planner declined. The main checkout, possibly with a conflicted landing in progress, and the planning worktree. | Nothing about an earlier integrator's landing in progress or a landing without cleanup. A conflicted landing left in the main checkout fails the next integrator's precondition (no staged changes, no modified tracked files), which stops and reports. |
| `integrate` (integrator) | Integrator lock; rebase in the worktree; `rereview`; gates; landing; cleanup. | Lock as above. Not landed: `integrate` again, or `review` if a re-review was recorded. Landed: the item is `complete` on the primary branch and is no longer classified, so a branch and worktree left by an incomplete cleanup stay. | None. The main checkout and the context worktree, possibly mid-rebase. | Nothing about an earlier integrator's rebase or landing in progress, a landing without cleanup, or the old base it noted (O4). |
| `steward` (steward) | Steward lock (in the sdlc repository's Git common directory); commits of definition edits and of the process review; `steward-reviewed`. | The stale `steward` claim is an attention entry. A steward lock left behind blocks the next steward start until it is unlocked (the start needs `steward.due && !locks.steward`), and is raised as stale only when it was taken from this repository. Once both are cleared, the steward is due again, because the covered list did not change. | `Completed since the last review` (the steward prompt). The sdlc repository's checkout, possibly with half-edited definitions. No work-item worktree and no scratch directory: the definition has no scratch section. | Nothing. It is told never to leave a definition half-edited, which a kill can do; the definitions are live through `~/.claude/agents` for every running agent (O5). |

### 1.7 What is lost

- **The agent's conversation**: its reasoning, every file and command output it read, decisions it had not
  written down yet, and advisor answers. The next agent rebuilds what it needs from records and files.
- **Its report**: the outcome line, and request texts for the sdlc repository that agents without filing
  rights (strategy reviewer, scope-request reviewer) put in their reports for the dispatcher to pass on.
- **The `agent-finished` event**: a killed run logs none (E2).
- **The outcome of the tool call in flight**, for example a running test suite. A resumed session does not rerun
  a tool that was running when the process ended (D-SESS).
- **Time and tokens**: everything the killed run spent and the next run repeats (section 1.8).
- **For the dispatcher**: its Monitor and cron tasks, which belong to the session. A new launch starts them again
  (CODE: `sdlc-claude-entry.md`, Start).

Kept: commits on every branch, uncommitted files in worktrees, scratch files, the orchestrator state, the claims
(now stale), and the transcript files. Claude Code deletes subagent transcripts after `cleanupPeriodDays`, 30
days by default (D-SUB).

### 1.8 Observed interruptions

From E2: dispatcher sessions ended at 2026-11-28T19:09:40Z, 2026-11-29T00:05:06Z, 00:10:19Z, 00:31:41Z and
15:44:34Z. From E1: 637 agent runs had ended by 2026-11-29T17:30Z. Eleven are not marked finished in their
transcript metadata. Two of them (WI-0061 implement and WI-0063 plan, 2026-11-28) have normal `release` and
`agent-finished` events in E2, so they were not interrupted. The other nine ended with a dispatcher session:

| Work item | Stage | Ran | Turns | Output tokens | Context at the last turn | Next run on the item: start after this run's last turn, stage, cache-creation tokens |
| --- | --- | --- | --- | --- | --- | --- |
| WI-0044 | review | 67 s | 13 | 4,629 | 63,181 | 2.1 min, review, 98,225 |
| WI-0062 | review | 83 s | 17 | 12,238 | 125,941 | 4.8 min, review, 195,771 |
| WI-0065 | strategy-review | 81 s | 20 | 9,614 | 96,767 | 1.9 min, strategy-review, 132,245 |
| WI-0060 | scope-request-review | 83 s | 9 | 4,389 | 43,052 | 1.8 min, scope-request-review, 25,361 |
| WI-0051 | rework | 32 s | 6 | 4,270 | 45,551 | 2.7 min, rework, 63,153 |
| WI-0061 | rework | 52 s | 10 | 6,197 | 76,413 | 2.4 min, rework, 111,804 |
| WI-0066 | plan | 83 s | 7 | 2,342 | 40,968 | 1.8 min, plan, 36,594 |
| WI-0067 | plan | 79 s | 21 | 9,491 | 76,989 | 1.9 min, plan, 138,000 |
| WI-0060 | resume | 19.1 min | 77 | 41,882 | 162,285 | 4.4 min, review, 241,722 |

- The first eight are one session (00:08:27Z to 00:10:19Z), all started at 00:08:55Z and cut off after 32 to 83
  seconds. The ninth ran 19 minutes. Its successor was a review, so its implementation had been committed before
  the kill; it lost its report, not its work.
- Together the nine spent 95,052 output tokens, 710,358 cache-creation tokens and 13,523,765 cache-read tokens.
  That is 9 of 637 runs (1.4%) and 0.6% of the 16,329,645 output tokens of all settled runs.
- Their contexts at the last turn were 40,968 to 162,285 tokens (median 76,413, sum 731,147). In the
  short runs most of that context is the startup context (definition, skill, prompt, first reads), which any
  fresh agent builds again.
- Every next run started 1.8 to 4.8 minutes after the killed run's last turn, once the user had answered the
  stale-claim question.
- Stale claims are not only those of cut-off runs. The 00:31:41Z kill left eleven claims: ten were released at
  00:35:50Z on the user's answer, and WI-0066's, whose item was also flagged, at 00:54:46Z (E2). Only one run
  was cut off then. The other ten runs had ended between 00:19:20Z and 00:31:23Z and are marked finished in
  their transcripts (E1), but the dispatcher logged no `release` or `agent-finished` event between 00:18:42Z and
  the kill (E2). Their claims went stale with the session, and their reports never reached the event log.

### 1.9 Observations

These follow from the code and definitions above. They are findings of this research, not changes.

- **O1. A started item without branch commits is stranded.** After `sdlc work-item start` and before the
  implementer's first branch commit, the item is `in-progress` while the implementer's claim is live and after
  the claim is released (CODE: `classify`). A killed implementer's stale claim makes it `needs-user` once, like
  every stale claim (section 1.3): the stale-claim question is the user's only chance to notice it. Once the user
  releases the claim, the item is `in-progress` with no claim: never restarted and never asked about again.
  E4 shows WI-0116 itself in the live-claim state during this implementation:
  `"stage":"in-progress","reason":"status is active with no branch commits"`.
  WI-0111 (active, not on this branch) addresses it.
- **O2. An interrupted user send-back can be lost.** A user send-back sets planning status `revise-requested`.
  The planner's first step in `plan-revise` sets it to `drafting`. If the planner is killed before its
  replacement commit, the classification no longer sees `revise-requested`. With an accepted latest round that
  still names the planning commit, the item goes to `plan-integrate` with the unrevised plan (CODE:
  `classifyPlanning`; `sdlc-planner.md`, Revise).
- **O3. An uncommitted findings file can block the strategy review.** Read literally, a `round-<n>.json` left
  uncommitted by a killed strategy reviewer fails the next reviewer's precondition. After two failed
  preconditions the dispatcher flags the item (CODE: `sdlc-strategy-reviewer.md`, Preconditions;
  `sdlc-claude-entry.md`, step 4).
- **O4. An interrupted integrator can skip the re-review check.** The integrator notes the old base before
  rebasing and keeps it only "for the rest of the stage". If it is killed after the rebase finished and before
  step 3 recorded a re-review, the next integrator finds the primary branch already an ancestor of the branch
  and goes straight to step 4. The overlap check of step 3 is skipped, and the branch can be merged without the
  re-review the shared files required (CODE: `sdlc-integrator.md`, Gate steps 1 and 3).
- **O5. A half-edited definition goes live.** A steward killed mid-edit leaves a partial agent definition in the
  sdlc checkout, and every agent that starts reads it through the symlink (CODE: `sdlc-steward.md`).
- **O6. Stale claims hold cap slots and need a question.** Until the user answers, stale claims count toward the
  caps (CODE: `classify`, `running`). In E2 the claims of the two sessions were released 1.4 minutes
  (00:11:44Z) and 4.2 minutes (00:35:50Z) after the kills, on the user's answers; one claim of a flagged item
  waited 23 minutes, because the item was also flagged and was left out of the question (WI-0124's request).
- **O7. A kill also loses the reports of agents that already finished.** Completions the dispatcher has not
  processed when it is killed leave no `agent-finished` event, and their claims turn stale with the others.
  Section 1.8 shows ten such runs in one session. A report is not a committed record, so nothing recovers it.
  The count rests on the transcripts' `finished` flag, which was wrong for two runs of 2026-11-28 (section
  1.8); WI-0099's request independently reports one agent cut off and eleven claims left stale at that kill.

## 2. Rehydrating the interrupted conversation

### 2.1 Can a dispatcher-started agent's conversation be continued?

- Claude Code can resume a subagent. "Resumed subagents retain their full conversation history, including all
  previous tool calls, results, and reasoning." Claude resumes one with the `SendMessage` tool, using the
  agent's ID or name as `to` (D-SUB, "Resume subagents").
- A subagent stopped with `TaskStop` can be resumed "once its stopped run has exited". One the user stopped
  with `x` in `/tasks` "doesn't auto-resume", and a message to it is refused (D-SUB).
- **After the dispatcher session is killed**: "subagent transcripts persist within their session. You can
  resume a subagent after restarting Claude Code by resuming the same session" (D-SUB). A session is resumed
  with `claude --resume <session-id or name>` (HELP, D-SESS). It is started under a chosen id with
  `--session-id <uuid>` (HELP). After a restart, "give Claude the subagent's agent ID" if a name no longer
  resolves; the ID is in `agent-{agentId}.jsonl` and `agent-{agentId}.meta.json` (D-SUB).
- So the documented route is: resume the dispatcher session, then the dispatcher sends a message to each
  interrupted agent's ID.
- The docs describe completed and `TaskStop`-stopped subagents, and resuming after a restart. They do not say in
  so many words that an agent cut off mid-run by the process exit resumes the same way. E3 contains the notice
  "It was running when the previous Claude Code process exited and did not complete. Its in-process state was
  lost." and "Resume it by sending it a message with". This point is **unverified**.
- **From a fresh dispatcher session** (a new launch, not a resume), the docs give no way to address another
  session's subagent. Treat that as not available (**unverified**).
- **After only the agent is killed** while the dispatcher lives, the same session can message it, within the
  limits above (D-SUB).
- Nothing in sdlc does any of this today. The entry agent's `tools:` list has no `SendMessage`. Its rule is to
  start agents with exactly the classification's prompt. `launch.mjs` passes neither `--resume` nor
  `--session-id`, though it forwards extra arguments after `--`, and its `--name` default (the repository
  directory name) is the same on every launch. Claims hold no session or agent id (CODE).

### 2.2 What would be restored

- The interrupted agent's whole conversation: its prompt, every tool call and result, and its reasoning (D-SUB).
  If it was compacted, only the summary and the later messages (D-SESS, for sessions).
- The tool set "from where the subagent first ran" (D-SUB). The system prompt: for a resumed session, "the
  resumed conversation keeps the system prompt it started with" until it is compacted (D-CC-CACHE, "Resuming a
  session"; D-CLI). That a resumed subagent likewise keeps the definition text it started with is
  **unverified**; if it does, it follows a definition the steward may have changed since.
- Not restored: the tool call in flight is not rerun (D-SESS, for sessions). Background commands and monitors
  are not restored (D-SESS).
- The repository is not part of the conversation. The resumed agent's view of its worktree, the primary branch
  and the item state is as of the kill. Anything that changed since, for example an item released and handed to
  a fresh agent, is not in it.

### 2.3 How token caching applies, and its limits

- The API caches by exact prefix: `tools`, then `system`, then `messages`. Hits need "100 percent identical"
  segments (D-API-CACHE). Claude Code re-sends the full context on every request (D-CC-CACHE).
- For resumed subagents, "when Claude resumes a subagent, the resumed run's first request can read the cache the
  original run warmed". Resuming a session sends the whole conversation again, and reads from cache "whatever
  part of its prefix is unchanged and still within the cache lifetime" (D-CC-CACHE).
- **Lifetime.** Subagents get five minutes, even on a subscription, unless a TTL is chosen. The main
  conversation gets one hour on a subscription within plan usage, and five minutes with an API key or cloud
  provider (D-CC-CACHE, "Which TTL each request gets"). The subagent TTL can be set to `1h` with
  `subagentPromptCacheTtl` or `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` (v2.1.242 or later), or with a
  subagent's `experimental` `cacheTtl` frontmatter (v2.1.248 or later) (D-CC-CACHE). The lifetime counts from
  the start of the last request that read or wrote the entry, and each hit refreshes it (D-API-CACHE).
- **Prices** for Claude Sonnet 5.5, the model of every killed run in E1: base input $2/MTok, 5-minute cache write
  $2.50, 1-hour write $4, cache read $0.10, output $10 (D-API-CACHE, pricing table). These are list prices; a
  subscription does not bill per token, so they compare costs, not bills.
- **Cold or warm.** A resume within the lifetime reads the context at the cache-read rate. A later resume
  writes it once at the cache-write rate, and the following turns read it. For the nine runs of section 1.8
  (731,147 context tokens), that is about $0.07 warm, $1.83 cold at the 5-minute rate, or $2.92 at the 1-hour
  rate. The nine runs had spent about $4.08 (95,052 output, 710,358 cache-write and 13,523,765 cache-read
  tokens) before they were killed (E1, computed with the D-API-CACHE prices, counting every cache write at the
  5-minute rate, the subagent default).
- **What invalidates the cache**: a different model; on most models a different effort level, though with an
  API key or subscription Sonnet 5.5 keeps it; changed tool definitions or system prompt, typically after a
  Claude Code upgrade; compaction (D-CC-CACHE, D-API-CACHE). Caches are isolated per organization, and on the
  Claude API per workspace (D-API-CACHE).
- **The dispatcher's own resume** also re-sends the dispatcher's conversation, which its definition calls long.
  That is a main-conversation request with the main TTL (D-CC-CACHE).
- **Timing in practice.** In E1 every next run started at most 4.8 minutes after the killed run's last turn. A
  rehydration started as quickly would usually have found the subagent caches warm, though the five minutes
  count from the start of the last request, which is earlier than its last transcript entry. That only holds if
  the dispatcher session is resumed at once and its claims are adopted without waiting for a question; today
  the release waits for the user (O6).

### 2.4 What sdlc would have to record or change (proposals)

- **P-R1, `scripts/launch.mjs`.** Start every entry session with a generated `--session-id <uuid>`. Record it in
  `entry.lock/owner.json` and the `entry-started` event. Offer a relaunch mode that runs `claude --resume <that
  id>` with the same `--agent`, permission mode and advisor arguments. Whether `--agent` must be repeated on a
  resume is **unverified**; D-SESS lists flags to pass again, and `--agent` is not among them.
- **P-R2, `sdlc-claude-entry.md`.**
  - Add `SendMessage` to `tools:`.
  - Add a section for a resumed session: start the Monitor again, because monitor tasks are not restored;
    session-scoped scheduled tasks are restored "with exceptions" (D-SESS), so check `CronList` before
    creating the cron task again (which exceptions apply is **unverified**). Adopt the previous session's
    claims. For each claim the classification marks resumable, send its
    agent a fixed resume message instead of starting a new agent.
  - What `initialPrompt` does on a resumed session is **unverified**. It is "Auto-submitted as the first user
    turn when this agent runs as the main session agent" (D-SUB), so a resume might repeat "Start the sdlc
    dispatch cycle".
- **P-R3, claim records** (`sdlc-orchestrator-state.mjs`).
  - Record the agent id and the session id of each claim, and the branch tips and Claude Code version at claim
    time. The agent id can come from the Agent tool's result ("the agent ID it received when it spawned that agent",
    D-SUB), or afterwards from the transcript, the way
    `usage` matches a run to its prompt header.
  - Add a command that re-stamps a resumed session's claims with its new `entryPid`, because `isStale` judges
    them by the old one.
- **P-R4, classification.** Mark a stale claim resumable only when all of these hold: it was not released; the
  transcript exists; no branch of the item moved since the claim; and the Claude Code version and the agent's
  definition are unchanged. Otherwise fall back to release and a fresh agent.
- **P-R5, every agent definition.** Add a rule for a resumed run: the last tool call may have run in part or in
  full; check `git status` and `git log` again; never repeat a side effect without checking whether it already
  happened (a commit, `work-item start`, `work-item new`, `scope-request`, `handoff`, `flag`).
- **P-R6, guard.** Confirm that a resumed subagent still runs its definition's PreToolUse guard hook. E3 contains
  "as a general-purpose agent with the same tools if its saved settings did not survive the restart", which would
  lose the hook and its write boundary. This is **unverified** and must be checked before any adoption.

### 2.5 Unverified points

- That `SendMessage` resumes an agent cut off by the process exit, not only completed or `TaskStop`-stopped
  ones (D-SUB is silent; E3 only).
- That no other session can address another session's subagent.
- That a resumed subagent keeps its definition's system prompt, model, effort and hooks (P-R6; D-SUB covers
  tools, model alias and effort parameters only for normal resumes).
- What `initialPrompt` does on a resumed entry session, and whether `--agent` must be passed again (P-R1,
  P-R2).
- The state left by the interrupted tool call: D-SESS says it is not rerun; whether it completed is unknown.
- That Claude Code always notifies the parent when one background subagent ends abnormally (section 1.2).

## 3. Approaches compared

Token cost is compared with starting a fresh agent from durable state, which is approach A.

### A. Fresh agent from durable state (today)

- **Preserves:** commits, uncommitted worktree files, scratch files, orchestrator state. Of the definitions,
  only the implementer's Resume section and the scope-request reviewer's approval check tell the next agent how
  to use them (section 1.6).
- **Token cost:** the baseline. The next agent rebuilds its context: in E1 the next runs wrote 25,361 to 241,722
  cache tokens. It also repeats whatever the killed run had not made durable, up to everything that run spent.
- **Limits:** the losses of section 1.7 and observations O1 to O7. Reasoning is never preserved.
- **Changes needed:** none.

### B. Fresh agent with a complete resume contract (proposal)

- **What it is.**
  - Every claimable definition gets what the implementer's Resume section has: inspect `git status`, staged
    files, a rebase or merge in progress, scratch files from an earlier instance of the same role, and side
    effects already made (start commit, filed requests, item-state keys).
  - Agents write a short progress note, `<role>-progress.md` in the scratch directory, at each milestone.
  - Releasing a stale claim records `interrupted: {agent, stage, at}` in the item state, and `buildPrompt` adds
    an `Interrupted:` line, so the next agent knows to look.
  - The specific gaps are closed:
    - O2: keep `revise-requested` until the replacement commit.
    - O3: the precondition checks the committed file.
    - O4: the integrator records the old base in the item state before rebasing.
    - O5: the steward edits definitions in a worktree and commits them whole.
    - O7: each agent logs its own outcome event (`sdlc-orchestrator-state.mjs event --type agent-report`)
      before it ends, so a report survives a dispatcher that never processed the completion.
- **Preserves:** everything A preserves, plus the decisions and next steps written in the progress note and
  records. Not the conversation.
- **Token cost:** about A's cost to rebuild context, but less repeated work, because more of the run is written
  down. Plus a few hundred output tokens per progress note.
- **Limits:** reasoning that was not written down is still lost, and the benefit depends on agents keeping the
  notes current. It works with any Claude Code version, session and transcript retention, so it is also the
  fallback every other approach needs.
- **Changes needed (proposals):**
  - Definitions: planner, strategy reviewer, reviewer, integrator, steward, and the implementer's Rework
    section.
  - `sdlc-orchestrator-state.mjs` (`release`) and `sdlc-dispatch-preview.mjs` (`buildPrompt`).
  - `tests/agent-definitions.test.ts` where it pins definition text.

### C. Rehydrate the interrupted conversation (proposal)

- **Preserves:** the whole conversation, with tool results and reasoning (D-SUB), on top of everything A keeps.
- **Token cost:**
  - One request that re-sends the context. Warm, that is a cache read; cold, one cache write. For the nine runs
    of section 1.8: about $0.07 warm and $1.83 cold, against $4.08 spent before the kill (section 2.3).
  - The dispatcher's own resume adds a re-send of its long conversation.
  - For the eight runs cut off within 83 seconds, a fresh agent rebuilds roughly the same startup context, so
    the saving is small. It grows with run length: WI-0060's 19-minute run held a 162,285-token context.
- **Limits:**
  - Resuming the dispatcher session, not a fresh launch, is the only documented route (D-SUB, section 2.1).
  - It rests on the unverified points of section 2.5, including the guard hook (P-R6).
  - Transcripts are deleted after 30 days (D-SUB).
  - A Claude Code upgrade or model change makes the first request cold (D-CC-CACHE).
  - The resumed agent's picture of the repository may be outdated, and its definition may be outdated too
    (**unverified**).
  - It does not help once a claim was released and a fresh agent has already worked on the item.
  - Keeping subagent caches for an hour to survive slower relaunches costs more than it saves: writing the 56.9
    million Sonnet 5.5 cache-creation tokens of all E1 runs at the 1-hour rate instead of the 5-minute rate (all
    assumed to be 5-minute writes today) costs about $85 more, while keeping the nine killed contexts warm saves
    at most about $1.75.
- **Changes needed:** P-R1 to P-R6, plus B as the fallback.

### D. Fresh agent with a digest of the interrupted transcript (proposal)

- **What it is.** At release, a script finds the killed run's transcript the way `usage` does. It writes the
  assistant text and the tool-call names and paths, without tool outputs, to the item's scratch directory. The
  prompt names that file.
- **Preserves:** the reasoning text and the sequence of actions; not tool results.
- **Token cost:** A's rebuild plus the digest, a fraction of the killed context.
- **Limits:**
  - Transcripts in the user's `HOME` hold unrelated and personal material. The steward's definition already
    restricts what may be extracted from them.
  - The transcript format is internal to Claude Code, which `usage` already depends on.
  - Agents would read outside their worktree.
- **Changes needed:** a new script, `buildPrompt`, and the definitions. B is a prerequisite.

### E. Fewer and shorter interruptions

- **What it is.** Other work items, each on its own process:
  - WI-0099 (active) would apply configuration changes without a relaunch. Its request reports that each of the
    launches at 00:08:27Z, 00:10:23Z and 00:31:47Z on 2026-11-29 changed the configuration, two of them 3 and 22
    seconds after a configuration commit. The kills of section 1.8 are the ends of the sessions those relaunches
    replaced.
  - WI-0124 (planned) would release an ended session's claims at launch without a question.
  - WI-0111 (active) would dispatch the state of O1 again.
  - Proposal: a drain mode, in which the dispatcher stops starting agents and the launcher waits for running ones
    before a planned relaunch.
- **Preserves:** everything, for planned relaunches; nothing more for crashes, closed terminals or reboots.
- **Token cost:** none beyond A; it removes the repeated work instead of recovering it.
- **Limits:** it does not cover unplanned kills.
- **Changes needed:** those work items, plus the drain proposal in the entry definition and `launch.mjs`.

### Comparison

| Approach | Preserves | Token cost against A | Main limits | Needs |
| --- | --- | --- | --- | --- |
| A, today | commits, files, scratch | baseline | reasoning lost; O1 to O7 | nothing |
| B, resume contract | A plus written notes and decisions | about A, less repeated work | unwritten reasoning lost | definitions, release, prompt |
| C, rehydrate | everything, with reasoning | one warm read or cold write of the context, plus the dispatcher's resume | same session only; unverified points; guard hook risk; outdated view | P-R1 to P-R6, plus B |
| D, digest | reasoning text, actions | A plus the digest | privacy; internal format | script, prompt, definitions, B |
| E, prevention | everything, planned relaunches only | none | unplanned kills | WI-0099, WI-0124, WI-0111, drain |

## 4. Recommendation

A combination, in this order. Every step is a proposal.

1. **E first.** Let WI-0111, WI-0124 and WI-0099 land through their own processes, and add a drain mode for
   planned relaunches.
   - All nine observed kills came from relaunches that changed the configuration, which WI-0099 would make
     unnecessary.
   - WI-0111 would fix the one state in which a kill strands an item for good (O1).
2. **B next.** It closes the gaps that lose work or skip a check today (O2 to O5, O7), whatever happens to
   caching.
   It makes a fresh agent take over deliberately, and it is the fallback rehydration needs anyway. Its cost is a
   few definition rules and two small script changes.
3. **C later, as an opt-in path for long runs.** Adopt it only after an experiment in a disposable repository
   has verified the points of section 2.5, the guard hook first. Use it only when the dispatcher session is
   resumed within the subagent cache lifetime, and only for claims whose item has not moved since. Keep the
   five-minute subagent TTL: a one-hour TTL costs more on all runs than it saves on interrupted ones (section
   3, C).
4. **Not D for now.** It reads private transcripts and an internal format for a benefit that B's progress notes
   mostly provide.

**Reasons.** Rehydration preserves the most, as the request expects. But the measured loss is small: 9 of 637
runs, 0.6% of output tokens, and eight of the nine had run less than 90 seconds, where a rehydrated context is
mostly the startup context a fresh agent builds anyway. The costly effects of a kill today are process gaps:

- a stranded item (O1);
- a lost send-back (O2);
- a blocked review (O3);
- a skipped re-review (O4);
- a live half-edited definition (O5);
- a question per stale claim (O6);
- lost reports of agents that had already finished (O7).

Rehydration fixes none of these. It also depends on resuming the dispatcher session and on behavior the
documentation does not state for agents cut off mid-run.
