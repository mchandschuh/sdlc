# Release the claims of an ended dispatcher session at launch without asking

## Observed need

Repository: sdlc. Source: process review 2026-11-29, first review, issue 2 and proposal P6, from the
orchestrator event log between 2026-11-28T20:30Z and 2026-11-29T00:32Z.

A dispatcher session that ends leaves the claims of its agents behind. The agents of an ended session cannot
still be running, but the next session asks the user before it releases their claims. In that window the
dispatcher was launched 3 times, and two ended sessions left 20 claims behind (9 and 11). Each set needed a
question to the user before anything was dispatched again (00:10:46Z to 00:11:41Z, and 00:32:14Z to
00:35:46Z). 19 claims were released on the answers. The twentieth (WI-0066) was left out of the second
question because the work item was also flagged, and stayed claimed until 00:54:46Z; no agent worked on
WI-0066 in that time.

The user decided on 2026-11-29T01:06:51Z, in the dispatcher session, in answer to proposal P6 (release the
claims of an ended entry session automatically at the next launch, instead of asking): "Yes".

## Required behavior

When a dispatcher session starts, every claim that belongs to an entry session that has ended is released
without a question. Each release is written to the event log with the work item, the stage, the agent and the
ended session. The cycle report names the released claims in one line.

A release starts nothing by itself and clears no flag: a work item flagged for the user stays flagged, and
the dispatch classification treats a released work item like any other unclaimed one.

If a configuration value selects this behavior, its default is the automatic release.

## Scope limits

Claims only, and only those of a session that has ended: a claim of a running session is never released this
way. Locks keep their configured stale handling. `.claude/sdlc-orchestrator.json` is the user's and is not
edited. Not part of this request: a started work item that is never dispatched again (WI-0111), resuming an
agent where it stopped (WI-0116), and applying configuration changes without a restart (WI-0099).
