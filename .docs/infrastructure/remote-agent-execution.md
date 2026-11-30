# Running sdlc agents and gates remotely

Research for WI-0250: what limits the throughput of a dispatcher session on the local machine today, and what
it would cost and change to run the gates, the agents, or both somewhere else. The document ends with a summary
of the options and their trade-offs for the user's decision.

- Section 1 measures the local baseline. Its numbers were taken on 2026-11-30 from data the repository already
  has and from three measurements made for this document.
- Section 2 describes the orchestrator as it is today, on the WI-0250 context branch at `95e69434`. It is
  existing behavior.
- Sections 3 and 4 compare the options. **Every change named there is a proposal.** Nothing here is adopted,
  no code, configuration, infrastructure, account or credential was changed for it, no cloud resource was
  created and no paid service was used. Follow-up work is described in prose only; whether any of it becomes a
  work item is the user's decision.
- WI-0106 (test timeouts under concurrent load), WI-0209 (test time limits), WI-0228 (`primary-gates` within
  `gateConcurrency`) and WI-0247 (the steward's suite run through `gate-run`) are planned or active on their
  own. This document refers to them and replaces none of them.

## Sources

Every number and conclusion names one of these keys. Prices name a key from the price table in section 3.1.

| Key | Source |
| --- | --- |
| CODE | The repository files named in the statement, at the context branch tip `95e69434` (master after WI-0149 and WI-0128). |
| R | The WI-0250 request, as copied into `request.text` of `.docs/work-items/WI-0250/work-item.json`: the user's observations of the dispatcher session of 2026-11-30. Used only for numbers this document could not reproduce. |
| PR | `.docs/process-reviews/2026-11-30.md`, the steward's process review of the same day. |
| E1 | The orchestrator event log `<git-common-dir>/sdlc-orchestrator/events.jsonl`, copied at 2026-11-30T20:26Z, 20:33Z and 20:46Z (each statement gives its own cut-off): events from 2026-11-28T17:05:01Z (the first `entry-started`) on. `gate-start` and `gate-end` events exist from 2026-11-29T21:40:28Z, when agents started to use `STATE gate-run`. Agent runs are read from `claim` and `release` events and from the 1,322 `agent-finished` events the dispatcher logs (CODE: `sdlc-claude-entry.md`, Dispatch cycle step 3). |
| E2 | `node .claude/scripts/sdlc-orchestrator-state.mjs usage` run at 2026-11-30T20:27Z: 1,350 run records built from the subagent transcripts, of which 1,346 started inside the E1 window. It took 18 s and wrote nothing. |
| E3 | `git log --first-parent --merges master`, cut off at 2026-11-30T20:30Z. A work item counts as completed at the first merge of its context branch (`Merge branch 'WI-####-<slug>'`, not `-planning`). For section 1.2, also the author and commit times of the merged branches of WI-0099, WI-0166 and WI-0237 (`git log <merge>^2`). |
| E4 | One full `yarn test` of the context branch at its start commit `6168a7cd`, before the rebase onto `95e69434`, run through `STATE gate-run` under `/usr/bin/time -v`, with a sampler that summed the resident memory of the run's process tree and read the machine's available memory every 250 ms, 2026-11-30T20:28:53Z to 20:29:45Z; and a 10-second sample of available memory just before it, 20:28:10Z to 20:28:20Z. |
| E5 | `/proc/<pid>/stat` and `/proc/<pid>/status` of the dispatcher's `claude` process (started 18:42:34Z by `scripts/launch.mjs`), read at 20:28:37Z, 20:30:09Z and 20:45:10Z; the process ancestry of an agent's shell; and the resident memory of the other Claude Code processes on the machine at 20:27Z (`ps`, sizes only). |
| E6 | A 15-minute sample of the whole machine, 2026-11-30T20:30:09Z to 20:45:10Z, once a second: CPU time of every process, split into the dispatcher's `claude` process, processes below a `gate-run`, the agents' other commands, and everything else; memory available; load average; number of claims. |
| E7 | A count of the entries that Claude Code marks `"isApiErrorMessage":true` in the transcripts of this repository's sessions and subagents. Only the timestamp and the error kind of each entry were read. |
| E8 | `node .claude/scripts/sdlc-dispatch-preview.mjs` run at 2026-11-30T20:34Z (read-only). |
| E9 | `nproc`, `free -g` and `uname` of the machine: 18 CPUs, 23 GiB of memory, Linux under WSL2. |
| E10 | The dispatcher's session transcript (the session of the `claude` process of E5, started 18:42:34Z): the timestamps of the entries containing "Concurrent subagent limit reached", up to 2026-11-30T20:27Z. Only the timestamps were read. |
| D-SUB | Claude Code docs, "Create custom subagents", section "Concurrent subagent limit": `https://code.claude.com/docs/en/sub-agents`, read 2026-11-30. |
| D-CLOUD | Claude Code docs, "Claude Code on the web" (cloud sessions, GitHub authentication, limitations): `https://code.claude.com/docs/en/claude-code-on-the-web`, read 2026-11-30. |
| D-GH | GitHub docs, "GitHub-hosted runners" reference: `https://docs.github.com/en/actions/reference/runners/github-hosted-runners`, read 2026-11-30. |

The scripts and raw output behind E1 to E8 were kept in the worktree's scratch directory, which is deleted with
the worktree; every value this document uses is written out here.

## 1. Baseline: one dispatcher session on the local machine

### 1.1 The machine and the session

- One machine runs the dispatcher, every agent, every worktree and every gate: 18 CPUs and 23 GiB of memory,
  Linux under WSL2 (E9).
- Every agent runs as a subagent inside the dispatcher's one `claude` process. An agent's shell commands are
  children of that process, which `scripts/launch.mjs` started as `claude --agent sdlc-claude-entry` (E5;
  CODE: `scripts/launch.mjs` line 3 and `claudeArguments`).
- The session measured most closely started at 2026-11-30T18:42:34Z with caps of 10 planners, 10 strategy
  reviewers, 4 implementers, 10 reviewers, 1 scope-request reviewer and 1 integrator, and `gateConcurrency` 2
  (CODE: `.claude/sdlc-orchestrator.json`; `gateConcurrency` is the default of `DEFAULT_CONFIG` in
  `.claude/scripts/sdlc-orchestrator-lib.mjs`).

### 1.2 Gate runs

From the 356 `gate-end` events up to 20:26:41Z (E1):

| Gate | Runs | Non-zero exit | Passing run: median | p90 | min | max |
| --- | --- | --- | --- | --- | --- | --- |
| `yarn typecheck` | 81 | 0 | 1.6 s | 2.9 s | 1.3 s | 6.2 s |
| `yarn build` | 88 | 0 | 1.8 s | 3.3 s | 1.5 s | 5.7 s |
| `yarn test` | 76 | 12 | 43 s | 125 s | 33 s | 234 s |

- **Typecheck and build cost nothing that matters.** Together they take under 4 s at the median (E1).
- **The suite's duration depends on the load.** The integrator's full-suite runs (`yarn test` and `yarn build &&
  yarn test`, `runMs` rounded to whole seconds) took 33 to 36 s in 11 runs ending between 15:20Z and 16:25Z,
  when few agents ran, and 42 to 277 s, median 76 s, in 14 runs ending between 18:46Z and 19:52Z, when the 18:42
  session ran at its caps; the passing ones among those 14 took 42 to 249 s (E1, `gate-end` events of
  `sdlc-integrator`). The two longest are WI-0237's `yarn build && yarn test` at 19:30:26Z (277 s, failed) and
  19:37:07Z (249 s, passed); the table above counts the `yarn test` command alone. The suite is the same apart
  from the work items merged in between. The steward measured a load
  average of 80 at 19:03Z, with a suite run of 203 s (PR, "Agent edits"). The request reports a load average
  between 38 and 60 for the rest of the session (R).
- **Some failures did not reproduce.** WI-0166's integration ran `yarn test` three times on the same commits:
  it failed at 19:06:46Z (233 s) and 19:11:42Z (197 s) and passed at 19:13:47Z (101 s) (E1); the branch's
  newest authored commit is from 18:57:42Z (E3). These two failures did not
  reproduce; whether load caused them is not shown. The other failed runs are not counted: nine are
  implementers' runs while they wrote tests, and the integrations of WI-0099 (18:46:05Z) and WI-0237
  (`yarn build && yarn test` at 19:30:26Z) each committed a test fix after the failure (babc0d52 at 18:47:11Z,
  ce0e06af at 19:32:53Z) before their next full run passed.
- **Waiting for a turn is mostly short, but adds up for the integrator.** 38 of 356 gate runs waited more than
  10 s for a turn; the longest wait was 155 s (E1, `waitMs`). The integrator's gate runs in the 18:42 session
  waited 393 s in all, 295 s of them in WI-0166's integration from 19:01:58Z (E1). A turn wait is time in which
  other gate runs hold both turns of `gateConcurrency` 2 (section 2, fact 3); it grows when those runs are
  slow.
- **About 4 to 8 suite runs per work item.** 120 full-suite runs (`yarn test`, `yarn build && yarn test`, or a
  reviewer's `yarn test`/`vitest run` with a JSON reporter) were made for 30 work items since 2026-11-29T21:40Z,
  4.0 per work item on average (E1); but most of those work items were implemented before the log has gate
  events. The three whose whole implementation, review and integration fall in the log had 5 (WI-0233), 8
  (WI-0232) and 11 (WI-0237) (E1). This document uses 4 to 8.

### 1.3 Agent runs

From E2, for the runs that started in the E1 window (2026-11-28T17:05Z to 20:27Z), with durations from the
transcripts (first to last entry):

| Agent | Runs | Median | p90 | Max | Agent hours |
| --- | --- | --- | --- | --- | --- |
| planner | 324 | 4.7 min | 17.1 min | 43.8 min | 38.0 |
| strategy reviewer | 217 | 3.0 min | 6.0 min | 11.0 min | 12.3 |
| implementer | 176 | 13.0 min | 29.5 min | 235.5 min | 48.4 |
| reviewer | 236 | 7.6 min | 13.3 min | 35.0 min | 32.6 |
| scope-request reviewer | 19 | 1.1 min | 2.0 min | 3.7 min | 0.4 |
| integrator | 358 | 0.5 min | 3.2 min | 20.0 min | 8.9 |
| steward | 16 | 23.7 min | 31.8 min | 40.1 min | 6.6 |

- 1,346 runs and 147.1 agent hours in 2.14 days (E2). The event log has 1,360 `claim` events, 1,351
  `release` events and 1,322 `agent-finished` events in the same window (E1).
- Models: 1,240 runs on Claude Sonnet 5.5, 90 on Claude Opus 5.5 (planner upgrades) and 16 on Claude Fable 5.2
  (E2). The dispatcher's own session is not in these numbers: `usage` reads subagent transcripts only (CODE:
  `.claude/scripts/sdlc-run-usage.mjs`, header).
- **Claim time is not run time.** A claim is released only when the dispatcher handles the agent's completion.
  From 18:42Z to 19:50Z the release came a median 11 s after the agent's last transcript entry (p90 135 s). From
  19:49:42Z to 20:24:51Z the dispatcher released nothing: seven runs that ended between 19:51Z and 20:16Z were
  released only at 20:24:51Z, 9 to 33 minutes after they ended (median 30 minutes), the moment a
  `request-approved` event records the user's answer to a question about a request draft (E1, E2). The
  dispatcher asks request-draft questions with AskUserQuestion (CODE: `sdlc-claude-entry.md`, "Ask the user").
  PR issue 3 reports the same stall behind questions on 2026-11-29 and 2026-11-30.

### 1.4 Throughput today

- **94 work items were completed** (first merge of their context branch on master) from 2026-11-28T17:05Z to
  2026-11-30T20:30Z, 2.14 days: **44 per day** (E3). This document uses 44 per day, about 1,320 per 30-day
  month, as today's throughput.
- The days differ widely: 3 on 2026-11-28 from 17:05Z, 74 on 2026-11-29 and 17 on 2026-11-30 up to 20:30Z
  (E3). The user restricted what the dispatcher started for most of the 21 hours from 2026-11-29T21:36Z to
  2026-11-30T18:43Z; agents ran for about four of them (PR, introduction and issue 2). 161 plans were merged in
  the same window (E3).
- In the 18:42 session, up to 20:30Z: 3 work items completed (WI-0099, WI-0166, WI-0237) and 11 plans merged
  (E3).
- Per completed work item, over all its runs (94 items with usage records; E2, E3): median 9 agent runs,
  0.98 agent hours, 222,000 output tokens, 27.8 million cache-read input tokens and 0.89 million cache-write
  input tokens (p90: 14 runs, 1.58 hours, 355,000, 49.9 million and 1.45 million).

### 1.5 The cost of one full `yarn test` run

Measured once (E4), with 8 to 9 claims held and a load average of 10.8 at the start and 15.5 at the end, so
below the session's peak:

| Measure | Value |
| --- | --- |
| Result | 45 test files, 943 passed, 1 skipped, exit 0 |
| Wall time | 52.1 s |
| CPU time | 321.4 CPU-seconds: 202.3 s user, 119.1 s system (617 % of one CPU on average) |
| Memory | Available memory fell from 17.8 GiB (20:28Z) to a minimum of 15.0 GiB during the run: about 2.8 GiB. The summed resident memory of the run's processes peaked at 6,154 MiB, which counts shared pages more than once. |
| Processes | 131 at most in the run's process tree |

- `vitest.config.ts` sets no pool or worker limit (CODE), so vitest 2.1.9 uses its default for a run without
  watch mode: one worker less than the CPU count (CODE: `node_modules/vitest/dist/chunks/resolveConfig.*.js`,
  `Math.max(numCpus - 1, 1)`), which is 17 workers on this machine (E9). Two suite runs at once, which
  `gateConcurrency` 2 allows, start up to 34 workers on 18 CPUs.
- 321 CPU-seconds per run and 4 to 8 runs per work item (section 1.2) is about 1,300 to 2,600 CPU-seconds,
  0.36 to 0.71 CPU-hours, of suite runs per work item, at the CPU cost per run measured here.

### 1.6 The cost of one agent session

An agent is not a process of its own: it runs inside the dispatcher's `claude` process, and the commands it runs
are that process's children (E5). Its cost is therefore given as its share of that process and of the commands
it runs.

| Measure | Whole session so far: 18:42:34Z to 20:28:37Z, 6,363 s, up to 23 claims and at most 20 running agents (section 1.7) | Quiet window: 20:30:09Z to 20:45:10Z, 900 s, 4 to 9 claims (mean 6.7) |
| --- | --- | --- |
| Agent runs claimed (E1) | 142, three of them claims of Agent calls the subagent limit refused (section 1.7) | 14 |
| Dispatcher process, its own CPU (E5) | 976 CPU-seconds: 0.15 CPUs | 116 CPU-seconds: 0.13 CPUs |
| Dispatcher process, memory (E5) | 711 MiB resident at 20:30Z | 774 MiB resident at 20:45Z; 892 MiB at most since the session started (`VmHWM`) |
| All commands the agents ran, gates included: the process's `cutime` plus `cstime` (E5) | 66,389 CPU-seconds: 10.4 CPUs | 6,565 CPU-seconds: 7.3 CPUs; the whole machine was busy 7.26 CPUs on average (E6) |
| Full-suite gate runs (E1), estimated two ways from E4: at 321 CPU-seconds per run, and at their logged wall time times the 6.2 CPUs E4's run used on average | 68 runs, 6,300 s of wall time: about 21,800 to 39,100 CPU-seconds, 33 % to 59 % | 17 runs, 927 s of wall time: about 5,460 to 5,750 CPU-seconds, 83 % to 88 % |
| Live processes sampled once a second (E6) | not sampled | below a `gate-run`: 3.43 CPUs; the agents' other commands: 0.16 CPUs; everything outside the session: 0.07 CPUs. The rest of the 7.26 busy CPUs ran in processes shorter than a second, which the sample misses. |
| Memory available on the machine (E6) | not sampled | 13.8 GiB at least, 17.9 GiB on average |

Per agent run, from these numbers:

- **Inside the dispatcher process:** about 7 CPU-seconds (976 for 142 claimed runs, or 139 without the three refused ones) and at most about 45 MiB of memory
  per running agent (892 MiB shared by up to 20 agents and the dispatcher). This part is small.
- **The commands it runs:** mostly test runs. Measured directly in the quiet window, processes below a
  `gate-run` used at least 3.43 of the 7.26 busy CPUs and the agents' other live commands 0.16 (E6); the
  estimates above put full-suite runs at 83 % to 88 % of the commands' CPU there. Over the whole session the
  same estimates give 33 % to 59 %. The rest, between about 27,300 and 44,600 CPU-seconds, about 190 to 310
  CPU-seconds per agent run, is not attributed by these measurements: a suite run at a load average of 40 to 80
  may cost more CPU than at the load of 11 to 15 of E4, and the targeted test runs, CLI calls and `tsc` runs of
  the busier session add up. Both shares are estimates; only the quiet window's 3.43 CPUs below `gate-run` is a
  direct measurement.
- An agent run as a separate process instead, as options B2 and D2 in section 3 would need, carries a Claude
  Code process of its own. Other Claude Code processes on the machine at 20:27Z, unrelated to the session, had
  between 0.1 and 0.5 GiB of resident memory (E5); that is an indication, not a measurement of an agent.

### 1.7 What limits throughput today

| Resource | Finding | Evidence |
| --- | --- | --- |
| CPU | **Limits gate latency, and with it the integrator.** The agents' commands used 10.4 of 18 CPUs on average over the session, and more at its peaks: a load average of 80 at 19:03Z. Suite runs account for an estimated 33 % to 59 % of that CPU over the session (section 1.6). The integrator's full-suite runs took 33 to 36 s at low load and 42 to 277 s, median 76 s, at the session's caps (249 s for the longest passing one), and two integrator suite runs failed without reproducing (section 1.2). | E5; E6; PR; E1 (section 1.2) |
| Memory | **Not limiting.** Available memory stayed at 15.0 GiB or more during the measured suite run and at 13.8 GiB or more in the quiet window. The request reports 8 GB available at the session's peak, which is still more than the 2.8 GiB one suite run takes. The request's 14 GB in use could not be reproduced after the fact. | E4; E6; R |
| The 20-subagent limit | **Limited the session for about 21 of its first 110 minutes, and refused three Agent calls.** Claude Code refuses an Agent call while 20 subagents run (D-SUB). The session held 20 or more claims for 20.9 minutes, in spans between 18:42:53Z and 19:08:15Z (E1). Sampled at nine moments in those spans, the claims were held each time by the 4 implementers and the steward, with 7 to 10 planners, 0 to 6 strategy reviewers, 1 to 4 reviewers, and the integrator at six of the nine (E1). It held more than 20 claims in three spans between 18:54:16Z and 18:54:56Z (18:54:16Z to 18:54:29Z, 18:54:37Z to 18:54:49Z, 18:54:51Z to 18:54:56Z), 23 at most (E1). The dispatcher's transcript records "Concurrent subagent limit reached" at 18:54:44Z (twice) and 18:54:54Z (E10). By their timing these belong to three claims released 5 to 10 s later without an `agent-finished` event: WI-0213's strategy reviewer and WI-0229's planner (claimed 18:54:39Z, released 18:54:49Z) and WI-0242's planner (claimed 18:54:51Z, released 18:54:56Z) (E1); the transcript entries were not matched to work items by their content. A claim count above 20 is not by itself a refusal, because a claim is released only after its agent has ended (section 1.3): the count reached 21 at 18:54:16Z with no refusal entry. After 19:20Z the session held 6 to 11 claims, mostly 7, apart from a few seconds while the dispatcher released and claimed (E1). The configured caps add up to 36, plus 15 urgent places (CODE: `.claude/sdlc-orchestrator.json`, `DEFAULT_CONFIG.urgentCaps`), so the limit, not the caps, decides when planning and review work is queued. The request saw up to 5 start entries waiting for a slot (R). | D-SUB; E1; E10; CODE; R |
| The implementer cap | **Limits implementation.** 4 implementers ran from 18:43Z to 19:45Z while about 31 work items waited in `implement` (E1; E8 lists 31 at 20:34Z). This is the configured cap of 4, not the subagent limit. | E1; E8; CODE |
| The integrator slot | **Limits completions while the session runs at its caps.** One integrator per repository is enforced (CODE: `validateConfig`, `caps.integrator must be 1`). From 18:42Z to 19:51Z the integrator ran 16 times for 50 of 69 minutes (72 %). In the 18:42 session the integrations ran for 2,884 s; their gate runs took 1,827 s of it running (`runMs`), 63 %, and 393 s waiting for a turn (`waitMs`), 14 %, so 77 % together. Over all integrations since gate runs are logged, gate run time was 2,889 of 6,971 s (41 %); all 393 s of the integrator's turn waits fall in the 18:42 session (E1, E2). At 20:34Z, 4 integrations and 12 planning merges waited for it (E8), partly because of the stall in section 1.3. The request reports that WI-0166 held the integrator for more than an hour (R); the log shows WI-0166's integration runs at 18:49Z (under a minute) and from 19:01:58Z (20 minutes, 1,202 s: 769 s running gates and 295 s waiting for a turn), and an earlier integrator claim of WI-0099 that stayed from 17:01:45Z to 18:42:53Z because its session had ended (E1, E2). | CODE; E1; E2; E8; R |
| Model rate limits | **Not limiting in the window.** No transcript entry in the E1 window is an API error. The only rate-limit entry found is "You've hit your 5-hour limit" at 2026-11-28T03:14Z, before the window; network errors followed at 04:27Z to 08:09Z (E7). | E7 |

**Conclusion.** Throughput today is limited by the integrator slot and the implementer cap, and CPU is the
resource behind the first of them: in the busy session, running gates took 63 % of the integrator's integration
time, and the integrator's suite runs took several times longer under load (42 to 277 s against 33 to 36 s).
Another 14 % was spent waiting for a gate turn, which `gateConcurrency` decides and slow runs lengthen. The
20-subagent limit bound for about 21 minutes, while planners, strategy reviewers and reviewers filled the places
beside the 4 implementers, and refused three Agent calls at 18:54Z. Memory and model rate
limits did not bind. The longest single stall in the session, 33 minutes, came from the dispatcher waiting for
an answer to a question (section 1.3), which none of the options below changes.

## 2. Today's orchestrator, as far as running elsewhere is concerned

Each option is judged against these facts.

1. **State lives in the local Git common directory.** Claims, item state, handoffs, the event log, the
   configuration of the session and the gate turns are files under `<git-common-dir>/sdlc-orchestrator/`; the
   integrator, main-checkout and steward locks are directories `<git-common-dir>/sdlc-<name>.lock/` created with
   one `mkdir` (CODE: `sdlc-orchestrator-lib.mjs`, header and `acquireLock`).
2. **Liveness is a local process id.** A claim records the `entryPid` of the session's `launch.mjs`; a claim is
   stale when that pid is dead or another entry holds the repository (CODE: `isStale`, `isAlive`, which uses
   `process.kill(pid, 0)`). A gate turn is a file named `<pid>-<runId>` and is held only while that pid is alive
   (CODE: `sdlc-orchestrator-state.mjs`, `holdsTurn`, `takeGateTurn`). A pid on another machine cannot be
   checked this way.
3. **Gate concurrency is counted in the turns of `STATE gate-run`.** At most `gateConcurrency` runs (default 2)
   execute across all worktrees of the repository; the command runs through the shell in the caller's
   directory, and `gate-start`/`gate-end` events record `waitMs`, `runMs` and the exit code (CODE: `gate-run`).
   `primary-gates` runs every gate in a temporary detached worktree, linking the `node_modules` of the
   repository (CODE: `primary-gates`); it does not take a turn (WI-0228 asks for that), and neither does the
   steward's suite run (WI-0247).
4. **One integrator.** `caps.integrator` must be 1 and the integrator lock is one directory (CODE:
   `validateConfig`, `LOCK_NAMES`). Holding that lock, the integrator merges each branch with `git merge
   --no-ff` in the main checkout, after checking that the main-checkout lock is free; it waits, or reports that
   it is waiting, while the lock is held (CODE: `sdlc-integrator.md`). The main-checkout lock is the short mutex
   that `sdlc work-item start` and the request filer take while they change the primary branch (CODE:
   `sdlc-integrator.md`, `sdlc-implementer.md`); the classification reports it as a stale lock for the user when
   its holder's session is gone or it is over 15 minutes old (CODE: `MAIN_CHECKOUT_LOCK_MAX_AGE_MS`,
   `sdlc-dispatch-preview.mjs`).
5. **The dispatch preview reads local Git objects.** Work-item facts come only from committed objects of the
   primary branch, the planning branches and the context branches, read with `git cat-file --batch`, plus the
   state of fact 1 and the request drafts in the main checkout (CODE: `sdlc-dispatch-preview.mjs`, header).
   Work done elsewhere is visible to it only once its commits are in the local repository.
6. **The guard is a hook of each agent definition.** It runs
   `node "$(cd "$HOME/.claude/agents" && pwd -P)/../hooks/sdlc-agent-guard.mjs" <role> --agent <name>` before
   every Bash, Edit, Write and NotebookEdit call (matcher `Bash|Edit|Write|NotebookEdit`; CODE: frontmatter of
   each of the nine `.claude/agents/sdlc-*.md`), so it needs the installer's
   `~/.claude/agents` link on the machine where the agent runs. It refuses `git push` for every agent ("pushing
   is never allowed without the user's explicit approval") and tag writes (CODE: `sdlc-agent-guard.mjs`). It is
   a backstop, not a sandbox (CODE: its header).
7. **Worktree isolation.** Each work item has its own worktree; `sdlc work-item start` creates it beside the
   main checkout (SKILL.md section 4).
8. **Agents are subagents of one session.** The dispatcher starts each agent "in the background with the Agent
   tool" after claiming it (CODE: `sdlc-claude-entry.md`, Dispatch cycle step 2). The claim comes first, so an
   Agent call that the 20-subagent limit refuses leaves a claim with no agent behind it until the dispatcher
   releases it. This happened three times in the 18:42 session: the refusals at 18:54:44Z and 18:54:54Z (E10)
   match, by their timing, three claims released 5 to 10 s later without an `agent-finished` event (E1; section
   1.7). Whether the dispatcher should stop starting entries while 20 subagents run is a possible follow-up for
   the user's decision; it is described here only.
9. **A local dependency.** `package.json` depends on `nodejs-common` as `file:../nodejs-common`, a sibling
   checkout (CODE: `package.json`). Any other machine that builds or tests the repository needs that checkout
   too. Measured on 2026-11-30: the tree at `95e69434` is 25.4 MB (`git archive 95e69434 | wc -c`: 25,436,160
   bytes), the packed history 14.6 MiB (`git count-objects -vH`, `size-pack`) and `node_modules` 100 MB
   (`du -sh node_modules`).

## 3. Options

### 3.1 Prices used

All prices are list prices as the page showed them when read; EUR prices exclude VAT; no currency is converted.

| Key | Page (URL), read 2026-11-30 | Prices taken |
| --- | --- | --- |
| P1 | Anthropic API pricing, `https://platform.claude.com/docs/en/about-claude/pricing` (redirected from `docs.claude.com`) | Per million tokens, input / output / 5-minute cache write / 1-hour cache write / cache hit: Sonnet 5.5 $2 / $10 / $2.50 / $4 / $0.10; Opus 5.5 $4 / $20 / $5 / $8 / $0.20; Fable 5.2 $8 / $40 / $10 / $16 / $0.20 |
| P2 | Claude plans, `https://claude.com/pricing` | Pro $20 a month billed monthly; Max $100 a month ("5x Pro usage every 5 hours and every week"); Ultra $200 a month ("No 5-hour limit" for verified accounts) |
| P3 | GitHub Actions runner pricing, `https://docs.github.com/en/billing/reference/actions-runner-pricing` | Linux 2-core $0.006 per minute; larger runners Linux 4-core $0.012, 8-core $0.022, 16-core $0.042, 32-core $0.082 per minute, "only available for organizations and enterprises using the GitHub Team or GitHub Enterprise Cloud plans"; minutes rounded up per job |
| P4 | GitHub product usage included, `https://docs.github.com/en/billing/reference/product-usage-included` | Included Actions compute per month: GitHub Free $12, GitHub Pro $18 |
| P5 | GitHub Codespaces billing, `https://docs.github.com/en/billing/concepts/product-billing/github-codespaces` | Compute per hour: 16-core $1.44, 32-core $2.88; storage $0.07 per GB-month |
| P6 | Hetzner dedicated servers AX, `https://www.hetzner.com/dedicated-rootserver/matrix-ax/` | AX42 (AMD Ryzen 7 PRO 8700GE, 8 cores, 64 GB DDR5 ECC): €99.00 a month, €49.00 setup. AX102 (AMD Ryzen 9 7950X3D, 16 cores, 128 GB DDR5 ECC): €259.00 a month, €129.00 setup |
| P7 | Hetzner Cloud General Purpose (dedicated vCPU), `https://www.hetzner.com/cloud/general-purpose/` | CCX33 (8 vCPU, 32 GB): from €117.99 a month or €0.1891 an hour; CCX43 (16 vCPU, 64 GB): from €234.99 a month or €0.3766 an hour; CCX53 (32 vCPU, 128 GB): from €453.49 a month or €0.7267 an hour; the monthly price caps the hourly bill |
| P8 | AWS EC2 On-Demand pricing, `https://aws.amazon.com/ec2/pricing/on-demand/`, whose prices load from the public data file `https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/US%20East%20(N.%20Virginia)/Linux/index.json` (published 2026-11-24T23:14:17Z) | US East (N. Virginia), Linux, per hour: c7i.4xlarge (16 vCPU, 32 GiB) $0.714; c7i.8xlarge (32 vCPU, 64 GiB) $1.428; m7i.8xlarge (32 vCPU, 128 GiB) $1.6128 |

Not priced: storage beyond what a price above includes, data transfer, backups, VAT, and any GitHub plan
upgrade. Machine sizes are not compared by benchmark; a vCPU of P7 or P8 is a hardware thread.

Two facts frame every cost below:

- **Compute is small next to model tokens at API prices.** At P1 prices, the tokens of one completed work item
  (section 1.4) cost a median $7.86 with 5-minute cache writes and $9.46 with 1-hour cache writes (p90 $13.79
  and $16.38), and all 1,346 runs of the window cost $1,376 to $1,630, $642 to $761 a day (E2 with P1). Claude
  Code's cache lifetime per write is not recorded in E2, so both are given. Whether today's runs are billed per
  token or by a plan is not known here; the one rate-limit message found (E7) is the kind a plan's 5-hour limit
  produces (P2). An option that moves agents to API billing changes the cost of a work item from cents to
  dollars.
- **Gate compute per work item is small.** About 0.36 to 0.71 CPU-hours of suite runs per work item (section
  1.5), about 16 to 31 CPU-hours a day at 44 work items a day.
- **Model cost is the same in options A, B1, C, D1 and E.** They change where compute runs, not how the model is
  billed, so their costs below are added compute only (B1 adds nothing if a plan already covers the usage). B2
  and D2 need a separate model credential per container or job, so their costs include tokens at P1 prices.

### 3.2 Option A: only the gate runs move to a remote runner; agents stay local

`STATE gate-run` would keep its turn and its events locally and run the command on a remote machine: copy the
worktree's committed tree (and the uncommitted files the gate needs) to a per-run directory on the runner over
SSH, run the gate there, stream the output back, and return the exit code.

- **Cost.** A dedicated runner: Hetzner AX42 €99 a month plus €49 setup (P6), about **€0.08 per work item** at
  1,320 a month; or Hetzner CCX33 at €0.1891 an hour, at most €117.99 a month (P7); or AWS c7i.4xlarge at
  $0.714 an hour (P8), $514 a month if it runs all 720 hours, about $0.39 per work item. Model tokens are
  unchanged.
- **Throughput and latency.** The 0.36 to 0.71 CPU-hours per work item of suite runs leave the local machine;
  in the 18:42 session that was 68 suite runs in 106 minutes, an estimated 3.4 to 6.1 CPUs of continuous load
  (section 1.6). A lone suite run needs 321 CPU-seconds (E4), so on the 8 cores of an AX42 it takes about 40 s
  or more, and longer when two run at once; the 33 to 36 s measured locally at low load used 18 CPUs (section
  1.2). That compares with 42 to 277 s, median 76 s, for the integrator's full-suite runs under load (section
  1.2). Each run adds the copy (a few MB of
  changed files once `node_modules` and `../nodejs-common` are on the runner) and an SSH round trip.
  Integrations, whose gate runs took 63 % of their time in the busy session and their turn waits another 14 %
  (section 1.7), get shorter accordingly; the waits shrink with faster runs and further if `gateConcurrency` is raised to
  the runner's capacity. No remote run was made, so these
  times are estimates. The agents' other commands stay local (section 1.6:
  0.16 CPUs of live processes in the quiet window; not attributed over the busy session).
- **Setup and maintenance.** Moderate: a runner with the same Node and Yarn versions, `node_modules` kept in
  step with `yarn.lock`, a checkout of `nodejs-common`, an SSH key, a wrapper script for the gate commands, and
  per-run directories that are cleaned up. The wrapper is a change to the configured `gates` or to
  `gate-run` (a follow-up).
- **Invariants.**
  - *One integrator*: unchanged; the integrator and its lock stay local.
  - *Main-checkout lock*: unchanged; nothing on the runner touches the main checkout.
  - *Agent guard*: unchanged for the agents. The copy is made by the wrapper inside `gate-run`, which the guard
    sees as one gate command; it must not be a `git push` to the repository's remote.
  - *Worktree isolation*: kept if each run gets its own directory on the runner, named by its run id.
  - *No push without the user's approval*: kept; nothing goes to the Git remote. The tree does leave the
    machine for a host the user controls, which is the user's decision.
  - *Credentials kept off agents*: the SSH key for the runner sits on the local machine, readable by the agents
    as Git credentials are today; it can be limited to one command on the runner. Tests need no credential.
- **Fit with claims, locks and dispatch preview.** Fits without change: the local `gate-run` process stays alive
  while the remote run lasts, so its turn and pid checks work (section 2, facts 2 and 3); `gateConcurrency` then
  counts remote runs and could be raised to the runner's capacity. The dispatch preview does not read gate
  runs. `primary-gates` runs the configured gates, so it would use the runner too.
- **Failure modes.** The runner or the network is down, and a gate fails for that reason with the SSH exit code
  (255) instead of a test failure; `gate-run` never retries, so agents must tell the two apart. A local
  `gate-run` killed by a signal frees its turn while the remote run may keep using the runner. `node_modules`
  or `nodejs-common` on the runner out of step with the branch. A full disk from per-run directories.

### 3.3 Option B: whole agents run remotely

Two forms were considered.

**B1, Claude Code cloud sessions.** Each agent would be a cloud session on Anthropic's infrastructure. A cloud
session clones the repository from GitHub, or from an uploaded bundle under 100 MB when the Claude GitHub App is
not installed, and pushes branches back through GitHub (D-CLOUD).

- **Cost.** "There's no separate charge for the cloud VM"; cloud sessions count toward the plan's usage limits
  and "share rate limits with all other Claude and Claude Code usage" (D-CLOUD). If a plan already covers
  today's usage, the added cost is **$0 per work item**. The plan itself is $100 or $200 a month for Max or
  Ultra (P2), $0.08 to $0.15 per work item at 1,320 a month; whether its limits allow today's usage cannot be
  shown here, for a plan whose limit was hit once before the window (section 1.7).
- **Throughput and latency.** All agent CPU and memory leave the local machine, and the 20-subagent limit no
  longer applies to them. The work does not reach the dispatcher until its branch is fetched back: every cloud
  session's result has to come back through GitHub or a teleport into a local terminal (D-CLOUD).
- **Setup and maintenance.** High: the dispatcher starts subagents with the Agent tool today (section 2, fact
  8); starting, tracking and collecting cloud sessions needs a different dispatcher. A setup script must install
  the sdlc agents, guard and CLI in each cloud environment, and `nodejs-common`.
- **Invariants.**
  - *One integrator*: kept only if the integrator stays local; a cloud integrator cannot take the local lock.
  - *Main-checkout lock*: not reachable from a cloud session (fact 1).
  - *Agent guard*: runs only if the cloud environment installs `~/.claude/agents` (fact 6).
  - *Worktree isolation*: each session has its own VM, so isolation is stronger than today.
  - *No push without the user's approval*: **broken**. Cloud sessions return work by pushing branches to
    GitHub (D-CLOUD); every agent's branch would be pushed without a per-push approval, unless the user approves
    that once as a policy change.
  - *Credentials kept off agents*: kept better than today: "GitHub credentials stay encrypted on Anthropic's
    servers and never enter a session's VM" (D-CLOUD).
- **Fit with claims, locks and dispatch preview.** Does not fit. Claims, locks and gate turns are local files
  with local pid liveness (facts 1 to 3); a cloud session can read none of them, `STATE gate-run` cannot count
  its gate runs, and the claim of a cloud agent can never be judged stale. The dispatch preview sees its work
  only after a fetch (fact 5).
- **Failure modes.** The plan's usage limit stops every agent at once (D-CLOUD); an environment expires while a
  question waits; a push conflicts with a local branch; the session cannot start because the branch is not on
  GitHub (D-CLOUD, troubleshooting).

**B2, agents in containers on a cloud VM.** Each agent would be a headless `claude` process in a container with
its own clone, on a VM such as Hetzner AX102 (€259 a month plus €129 setup, P6), with the repository and its
state still on the local machine.

- **Cost.** The VM: about **€0.20 per work item** at 1,320 a month (P6). Each container needs a Claude login:
  either the user's plan token copied to the VM, or an API key billed per token: a median **$7.86 to $9.46 per
  work item**, about $10,400 to $12,500 a month at 1,320 work items (section 3.1, P1). All runs of the window,
  including plans and reviews of work items not yet completed, came to $642 to $761 a day.
- **Throughput and latency.** As B1 for CPU and memory; the subagent limit does not apply to separate
  processes. A separate Claude Code process per agent costs more memory than a subagent (section 1.6).
- **Setup and maintenance.** High: a new launcher instead of the Agent tool, container images with the sdlc
  installation and `nodejs-common`, and a way for results to come back.
- **Invariants.**
  - *One integrator*: kept only if the integrator stays local; a container cannot take the local lock.
  - *Main-checkout lock*: not reachable from a container (fact 1).
  - *Agent guard*: runs only if each image installs `~/.claude/agents` (fact 6).
  - *Worktree isolation*: kept, one container and clone per agent.
  - *No push without the user's approval*: kept only if results come back by a transport other than a push to
    the Git remote, for example bundles that the local machine fetches from the VM.
  - *Credentials kept off agents*: **broken**: a plan token or API key must be inside each container, readable
    by the agent.
- **Fit with claims, locks and dispatch preview.** As B1: the state is local, the agents are not. Moving the
  state to the VM as well makes this option C.
- **Failure modes.** As B1, plus the VM's availability, and a leaked API key.

### 3.4 Option C: one larger cloud VM or dev box runs the whole dispatcher session

The repository, the dispatcher, the agents and the gates move together to one bigger machine; the user connects
to it over SSH (with `tmux`) or Claude Code's Remote Control.

- **Cost.** Hetzner AX102, 16 cores and 128 GB: €259 a month plus €129 setup (P6), about **€0.20 per work
  item**. Hetzner CCX53, 32 vCPU and 128 GB: at most €453.49 a month, €0.7267 an hour (P7). AWS m7i.8xlarge, 32
  vCPU and 128 GiB: $1.6128 an hour (P8), $1,161 a month if it runs all 720 hours, $387 at 8 hours a day.
  GitHub Codespaces 32-core: $2.88 an hour (P5), $691 at 8 hours a day for 30 days. Model tokens unchanged.
- **Throughput and latency.** Section 1.7's CPU limit moves out: a 16-core, 32-thread machine with 128 GB
  against 18 CPUs and 23 GiB. Suite runs and integrations get shorter in the measure the CPU limit eases. The
  20-subagent limit, the implementer cap and the single integrator stay as they are; the dispatcher's question
  stalls too. Latency to the user is an SSH round trip.
- **Setup and maintenance.** Moderate: install Node, Yarn, Git, Claude Code and the sdlc checkout
  (`install.mjs` for the hooks, agents link and registry), clone the repositories with `nodejs-common`, log in
  to Claude Code, keep the machine updated, and back up its Git common directory (which holds the orchestrator
  state). The local machine's other tools are not on it.
- **Invariants.**
  - *One integrator*, *main-checkout lock*, *agent guard*, *worktree isolation*: all kept, unchanged, because
    the whole single-host model moves as it is.
  - *No push without the user's approval*: kept; the guard still refuses `git push` to agents. The user's own
    pushes happen on the VM.
  - *Credentials kept off agents*: as today, not better: the Claude login and any Git credential on the VM are
    readable by the agents, which run as the same user. The repository and its history also leave the local
    machine for a provider's host.
- **Fit with claims, locks and dispatch preview.** Fits without change: one host, one Git common directory, one
  `launch.mjs` process, local pids (facts 1 to 5).
- **Failure modes.** The VM or its provider is down and nothing runs; a dropped SSH connection without `tmux`
  ends the session (its claims are released when the next session starts, CODE: `sdlc-claude-entry.md` runs
  `release-ended` at its start); the orchestrator state is lost with
  the VM if it is not backed up; an hourly VM left running costs its monthly cap.

### 3.5 Option D: CI-hosted runners (GitHub Actions)

**D1, gates on Actions.** `gate-run` would trigger a workflow run for the branch and wait for its result.

- **Cost.** The repository's `origin` remote is on GitHub, and its owner appears to be a personal account (the
  owner in the remote URL is the account the configured commit trailer names); this was not checked with
  GitHub, and neither was whether the repository is private. For a personal account only the standard runners
  apply: larger runners need a Team or Enterprise Cloud plan (P3). A private repository's standard Linux runner
  has 2 CPUs and 8 GB (D-GH) at $0.006 a minute (P3); a public repository's standard runners are free (D-GH).
  One suite run needs at least 321 CPU-seconds / 2 CPUs, about 3 minutes, plus checkout and `yarn install`:
  about 4 to 5 billed minutes, $0.024 to $0.030 (an estimate; no run was made on a runner). 4 to 8 runs per
  work item come to about **$0.10 to $0.24 per work item**, about $130 to $320 a month at 1,320 work items, less $12
  (Free) or $18 (Pro) of included usage (P4). Free for a public repository.
- **Throughput and latency.** Worse than today at low load: 4 to 5 minutes per suite run against 33 to 52 s
  locally at low to moderate load (sections 1.2 and 1.5), plus queueing for a runner. It frees the local CPU from suite runs as option A does.
- **Setup and maintenance.** Moderate: a workflow (a new CI configuration), a way to give the runner
  `nodejs-common` (it is a sibling checkout, not a published package), and a GitHub token on the local machine to
  start runs and read results.
- **Invariants.**
  - *One integrator*, *main-checkout lock*: unchanged, both stay local.
  - *Agent guard*: unchanged for agents; the trigger runs inside `gate-run`.
  - *Worktree isolation*: each workflow run has a fresh VM.
  - *No push without the user's approval*: **broken**. A workflow runs on commits that are on GitHub, so every
    gate run needs the branch pushed first.
  - *Credentials kept off agents*: the GitHub token that starts the runs is on the local machine, readable by
    agents.
- **Fit with claims, locks and dispatch preview.** The turn and the events stay local as in option A; a turn is
  held while the local `gate-run` waits for the workflow. The preview is unaffected.
- **Failure modes.** GitHub Actions outages or queueing; a run that tests a different commit than the worktree
  holds (uncommitted changes are not on GitHub); the included usage running out mid-month (P4).

**D2, whole work items on Actions.** An agent per job, for example a Claude Code action.

- **Cost.** Runner minutes for the agent's whole run: 0.98 agent hours per work item (section 1.4) on a 2-CPU
  runner is about 59 minutes, **$0.35 per work item** (P3), about $470 a month; plus the model: a plan token or
  an API key in the repository's secrets, at API prices $7.86 to $9.46 per work item (section 3.1).
- **Throughput and latency.** As B1: agent CPU and memory leave the local machine, and every result comes back
  through GitHub before the dispatcher sees it.
- **Setup and maintenance.** High: a new dispatcher that starts and tracks jobs, a workflow per agent role
  (a new CI configuration), and the sdlc installation and `nodejs-common` in every job.
- **Invariants.**
  - *One integrator*: kept only if the integrator stays local; a job cannot take the local lock.
  - *Main-checkout lock*: not reachable from a job (fact 1).
  - *Agent guard*: runs only if each job installs `~/.claude/agents` (fact 6).
  - *Worktree isolation*: stronger, a fresh VM per job.
  - *No push without the user's approval*: **broken**: each job needs its branch on GitHub and pushes its result
    there.
  - *Credentials kept off agents*: **broken**: the model credential is a secret inside every job, readable by
    the agent.
- **Fit with claims, locks and dispatch preview.** As B1: does not fit.
- **Failure modes.** As B1, plus job time limits and secrets exposure in a repository whose agents can change
  workflows.

### 3.6 Option E: stay local, with tuning

Each lever below is a configuration or code change for a follow-up; none was made.

- **Bound the workers of one suite run.** vitest starts 17 workers per run on this machine (section 1.5); two
  runs start 34. A `maxWorkers` setting in `vitest.config.ts` or on the gate command would keep two runs within
  the 18 CPUs.
- **Count every suite run.** WI-0228 (`primary-gates`) and WI-0247 (the steward's run) bring the two uncounted
  kinds of suite run under `gateConcurrency`. The steward's uncounted run overlapped a failing integration on
  2026-11-30 (PR, "Request drafts written").
- **`gateConcurrency`.** 1 instead of 2 removes the overlap but makes every gate wait for the one before it;
  more than 2 adds contention on 18 CPUs.
- **Caps within the subagent limit.** The caps add up to 36 plus 15 urgent places against 20 subagents (section
  1.7); in the 18:42 session the limit refused three Agent calls, each leaving a claim without an agent for 5 to
  10 s (section 2, fact 8). Lower planner, strategy-reviewer and reviewer caps keep places free for implementers and the integrator;
  `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` raises the limit (D-SUB), which on this machine adds CPU load.
- **Raise the implementer cap** only together with less CPU per run; it is the cap that bound implementation
  (section 1.7).
- **Test sharding** (`vitest --shard`) splits the files of one run across processes; on one machine it does not
  reduce the CPU a run needs, so it pays only with a second machine (option A or D).
- **Memory limits per agent** do not apply to the agent itself: all agents share one process (section 1.6). The
  commands an agent runs are separate processes whose memory could be bounded, a gate run for example, but
  memory did not bind (section 1.7).
- **Cost.** Nothing to buy: **€0 per work item and €0 a month**; model cost unchanged.
- **Throughput and latency.** Fewer failed suite runs that do not reproduce, and gate times nearer the 33 to 52 s
  of a lightly to moderately loaded machine (sections 1.2 and 1.5); total CPU stays 18. It does not raise the ceiling.
- **Setup and maintenance.** Low: a few configuration values and small changes in work items already filed.
- **Invariants.** All six are kept as today: one integrator, the main-checkout lock, the agent guard, worktree
  isolation, no push without the user's approval, credentials kept off agents as today.
- **Fit with claims, locks and dispatch preview.** Fits; these are the knobs the orchestrator already has.
- **Failure modes.** Lower caps or concurrency leave capacity unused at quiet times; fewer vitest workers make a
  lone suite run slower.

## 4. Comparison

| | A: gates remote | B1: cloud sessions | B2: agent containers | C: one larger VM | D1: gates on Actions | D2: work items on Actions | E: local tuning |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Model cost | As today | As today, if the plan's limits hold | Separate credential per container: plan token or API | As today | As today | Separate credential per job: plan token or API | As today |
| Added cost per work item at 1,320 a month | €0.08 (AX42) to $0.39 (AWS, always on) | $0 with a plan in use (the plan: $0.08 to $0.15) | €0.20 VM plus $7.86 to $9.46 tokens (API) | €0.20 (AX102) to $0.88 (AWS, always on) | $0.10 to $0.24 (private), $0 (public) | $0.35 plus $7.86 to $9.46 tokens (API) | €0 |
| Added cost per month | €99 (+€49 once) to $514 | $0 with a plan in use (the plan: $100 to $200) | €259 plus $10,400 to $12,500 | €259 (+€129 once) to $1,161 | $130 to $320, less $12 to $18 | $470 plus $10,400 to $12,500 | €0 |
| Throughput and latency | Suite runs off the local CPU; integrations shorter | Agent load off the machine; results via GitHub | As B1 | More CPU and memory for everything; caps unchanged | Slower gates (4 to 5 min); local CPU freed | As B1 | Fewer contention failures; no higher ceiling |
| Setup and maintenance | Moderate | High | High | Moderate | Moderate | High | Low |
| One integrator | Kept | Only if it stays local | Only if it stays local | Kept | Kept | Only if it stays local | Kept |
| Main-checkout lock | Kept | Unreachable | Unreachable | Kept | Kept | Unreachable | Kept |
| Agent guard | Kept | Needs install in each environment | Needs install in each image | Kept | Kept | Needs install in each job | Kept |
| Worktree isolation | Kept (per-run directory) | Stronger (VM per session) | Kept (container per agent) | Kept | Stronger (VM per run) | Stronger (VM per job) | Kept |
| No push without approval | Kept | Broken | Kept only without Git push | Kept | Broken | Broken | Kept |
| Credentials kept off agents | As today, plus a runner key | Better (GitHub proxy) | Broken (token in container) | As today, on the VM | As today, plus a GitHub token | Broken (secret in job) | As today |
| Claims, locks, dispatch preview | Fit unchanged | Do not fit | Do not fit | Fit unchanged | Fit (turn held while waiting) | Do not fit | Fit unchanged |
| Main failure modes | Runner down looks like a failed gate | Plan limit stops all agents | Key leak, VM down | VM down stops all; state needs backup | Push needed; queueing | Push needed; secrets | Unused capacity |

## 5. Summary of the options and their trade-offs

Measured today: 44 completed work items a day; throughput is limited by the single integrator and the
implementer cap, with CPU contention behind the integrator (at the session's caps, running gates took 63 % of
the integrator's integration time and waiting for a gate turn another 14 %, and its suite runs took 42 to 277 s
against 33 to 36 s at low load); the 20-subagent limit bound for about 21 minutes and refused three Agent calls;
memory and model rate limits did not bind; and the longest stall, 33
minutes, was the dispatcher waiting for an answer, which no option changes.

- **A, gates on a remote runner:** the cheapest way to take suite runs off the local CPU, about €99 a month
  (€0.08 per work item); keeps every invariant and fits the orchestrator unchanged; needs a wrapper script and a
  runner to maintain; a runner failure looks like a gate failure.
- **B, whole agents remote:** cloud sessions cost nothing beyond the plan but break the no-push rule and cannot
  see the local claims, locks and gate turns; containers on a VM need a new launcher and, with API billing, cost
  $7.86 to $9.46 per work item in tokens, $10,400 to $12,500 a month at today's throughput.
- **C, one larger VM:** moves everything as it is, so every invariant and the orchestrator fit are kept; €259 a
  month (€0.20 per work item) for 16 cores and 128 GB on a dedicated server, up to $1,161 a month on AWS; it
  eases CPU but not the caps, and the repository and its orchestrator state then live on a provider's host.
- **D, GitHub Actions:** for gates, about $130 to $320 a month for a private repository but slower than local
  runs and every gate needs a push; for whole work items it breaks the no-push rule and puts the model credential
  into every job.
- **E, local tuning:** free and keeps everything; bounding vitest's workers, counting every suite run (WI-0228,
  WI-0247) and keeping the caps within the 20-subagent limit reduce contention, but the machine's 18 CPUs stay
  the ceiling.

**A preferred option, as input to your decision, not a decision.** Start with E, because it costs nothing and
removes contention that today makes suite runs several times slower and some fail without reproducing. If that
is not enough, add A with one dedicated runner, roughly €99 a month plus €49 setup (Hetzner AX42, P6), about
€0.08 per completed work item at today's throughput; it keeps the single-host orchestrator, the guard and the
no-push rule as they are. C is the alternative if the local machine should be freed entirely, at roughly €259 a
month plus €129 setup (Hetzner AX102, P6). B and D conflict with the no-push rule and with local orchestrator
state, and B2 and D2 with API billing cost dollars per work item in tokens where options A and C cost cents in
compute.
Which option, if any, to pursue is yours to decide.
