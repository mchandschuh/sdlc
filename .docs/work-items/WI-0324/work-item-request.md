---
title: Release an integrator lock whose holder is gone without asking the user, when the merge target's checkout shows no unfinished integration
priority: high
authoredBy: sdlc-stability-improver WI-0171
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the stability review of the work items
completed up to 2026-12-02 (WI-0171, WI-0178, WI-0203 and 16 others). Sources: the orchestrator event log
(`<git-common-dir>/sdlc-orchestrator/events.jsonl`) and the dispatcher session that started at
2026-12-01T20:00:07Z (entry pid 1301088). All times are UTC.

An integrator lock that outlives its holder stops every integration and every plan integration of its merge
target until the user answers. It happened twice in 19 hours of that session, and both times the answer was
"clear it", carried out as a plain `STATE unlock --name integrator` with no further step.

| | Stop 1 | Stop 2 |
| --- | --- | --- |
| Lock taken | 2026-12-01T19:59:50 by the integrator of WI-0171 (entry pid 38999) | 2026-12-01T22:36:35 by the integrator of WI-0203 (entry pid 1301088) |
| Holder gone | The dispatcher session ended at 20:00:00. `release-ended` released its 9 claims at 20:00:11, the WI-0171 integrate claim included (`endedSession: 38999`). | The integrator's run ended on an API failure. The dispatcher released its claim at 2026-12-02T14:41:53 (`agent-finished`: "agent died"). |
| Lock left behind | Yes: `release-ended` releases claims only. | Yes: releasing a claim does not release the lock. |
| Classification | `stale-lock`, stage `needs-user`: "the integrator lock is held but no integrator is running in this session" | The same entry. |
| Dispatcher asked | 11 times "Do you want me to unlock the integrator?" between 20:07:42 and 20:50:13; 35 of its messages in that time list the lock as waiting on the user. | 4 times, 14:42:21 to 14:48:36. It had checked first: "Nothing was mid-merge, master is unchanged and the main checkout is clean." |
| User answered | 20:53:14 | 14:48:46 |
| Unlocked | 20:53:21 | 14:48:51 |
| Held without a holder | 53 minutes (the event log has no event from 20:16:29 to 20:48:43, so about 21 minutes of them with the host running) | 7 minutes |
| Waiting behind it | "all 11 integrations and 8 plan integrations" (dispatcher, 20:49:05). Reviewed and accepted in that time and held: WI-0178 (20:07:36), WI-0259 (20:08:16), WI-0262 (20:08:25), WI-0261 (20:11:07), WI-0209 (20:12:32), and the accepted plans of WI-0276, WI-0265 and WI-0277. | WI-0203, WI-0262, WI-0245, WI-0243, WI-0276 (dispatcher, 14:48:36). |

Why it is the process, not a decision of the user:

- In stop 1 the process had already decided, without asking, that the holder could not be running: it released
  the same integrator's claim at session start (WI-0124). The lock record holds the same `entryPid`.
- In both stops the question had one answer, and nothing the user knew decided it. In stop 2 the dispatcher
  established by itself the facts that made the release safe, and still had to ask.
- `staleLock` accepts only `needs-user` (`validateConfig` in `.claude/scripts/sdlc-orchestrator-lib.mjs`
  rejects every other value), so no configuration avoids the stop.

No request or work item covers it. WI-0124 (complete) releases the claims of an ended session and says "Locks
keep their configured stale handling". WI-0127 (active) is about `unlock` releasing a lock that another agent
holds. WI-0262 (complete) made the lock one per merge target and kept the stale handling.

## Required behavior

- An integrator lock is released without a question, at session start and in every dispatch cycle, when both
  of these hold:
  1. Its holder is gone, by the two conditions the dispatch classification uses today to report the lock as
     stale: the lock was taken by an entry session that has ended, or the running session has no integrator
     claim for the lock's merge target.
  2. Deterministic checks show that no integration was left unfinished in the checkout the integrator merges
     in. At least: that checkout has the merge target checked out, no merge, rebase or cherry-pick is in
     progress there, and no tracked file has an uncommitted change.
- The release is written to the event log with the lock, its merge target, the former holder (owner, work
  item, entry session) and which of the two conditions applied, so that reviews can count it. The cycle
  report names it in one line.
- When a check of point 2 fails, the lock stays, the attention entry stays `needs-user`, and its reason names
  the check that failed and what it found, so that the question to the user says what has to be looked at.
- A release starts nothing by itself. The work item the lock named is classified like any other work item
  afterwards.
- `staleLock` selects the behavior. `needs-user` keeps today's behavior for every stale lock. Which value is
  the default is the user's decision; for claims, WI-0124 made the automatic release the default.

## Scope limits

- The integrator lock of each merge target only. The `main-checkout` lock and the `steward` lock keep their
  stale handling.
- A lock whose holder is running is never released this way. The ownership rule of `unlock` (WI-0127) and the
  release of claims (WI-0124) do not change.
- Nothing is repaired: a context worktree that the gone integrator left rebased, or in a stopped rebase, is
  left as it is for the next integrator, as it is today after the user's answer.
- `.claude/sdlc-orchestrator.json` is the user's and is not edited by this work item.
- What the dispatcher does when the user tells it to unlock does not change.
