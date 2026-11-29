# Apply orchestrator configuration changes without restarting the dispatcher

## Observed need

Found by the process reviews of 2026-11-28 and 2026-11-29 in the sdlc repository, from the orchestrator
event log (`<git-common-dir>/sdlc-orchestrator/events.jsonl`).

`scripts/launch.mjs` writes the effective configuration once, to
`<git-common-dir>/sdlc-orchestrator/config.json`, and `loadConfig` in
`.claude/scripts/sdlc-orchestrator-lib.mjs` reads only that file while it exists. An edit to
`.claude/sdlc-orchestrator.json` therefore reaches a running dispatcher session only when the session is
launched again, and a relaunch ends every agent the session started.

- 2026-11-28: d1e8f40 (17:44Z) removed `schema-validate` from the gate list. The running session kept the
  old list, so the integrators of WI-0049 (18:01Z) and WI-0046 (18:44Z) still ran the removed gate, failed
  and flagged their work items. Both waited for the relaunch at 19:09:59Z.
- 2026-11-29: the dispatcher was launched three times in 24 minutes (00:08:27Z, 00:10:23Z, 00:31:47Z).
  Each `entry-started` event logs a configuration that differs from the one before it in caps or round
  limits, and the configuration commits d9ca8e1 (00:08:24Z) and f33cd8f (00:31:25Z) precede a launch by 3
  and 22 seconds.
  - The session started at 00:08:27Z ended at 00:10:19Z. 8 of its 9 agents were cut off after at most 84
    seconds; their 53,170 output tokens were discarded. It left 9 stale claims.
  - The session started at 00:10:23Z ended at 00:31:41Z. One agent was cut off (WI-0060, after 19
    minutes) and 11 claims were left stale.
  - Each set of stale claims needed a question to the user before the work items could be dispatched
    again (asked 00:10:46Z, answered 00:11:41Z; the second answered at 00:35:50Z).

## Required behavior

A change to the configuration file takes effect in a running dispatcher session at its next dispatch
classification, without a relaunch: caps, round limits, gates and the steward interval. Options given on
the launch command line keep their precedence over the file. Agents that are already running finish
under the values they started with.

When the changed file is not valid, the last valid effective configuration stays in force and the
classification reports the problem once, as an `attention` entry for the user.

Each change of the effective configuration is logged as an event with the new values.

## Scope limits

The configuration file's format and values are not changed, and no code writes to that file. Settings that
are fixed when the session process starts (the advisor model) are out of scope. Stale-claim handling is
not changed. Tests use temporary repositories and fixture configuration, never the live configuration
file or the repository's live orchestrator state.
