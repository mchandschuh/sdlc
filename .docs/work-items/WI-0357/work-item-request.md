---
title: "Release stage runner: run pre, action and post invocations with retries, time limits and logs"
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0356
---

## Observed need

Every stage needs the same execution of pre, action and post invocations. One runner keeps their behavior the same in all of them.

Part of the release delivery design the owner approved on 2026-12-23. The owner requires this set for the ongoing Vector
intake work.

## Required behavior

- Runs the stages, steps and invocations that WI-0356 defines, in order, with its failure, `post` and retry rules.
- Checks the configuration and the presence of required variables before the first invocation starts.
- Ends an invocation and its child processes at its time limit. A cancelled run is recorded as cancelled, and `failure` and
  `always` posts still run.
- Keeps the output of each attempt in a log and hides the values of variables marked secret.
- Records progress durably, so that an interrupted run can be resumed without repeating a completed step.
- `sdlc release run <stage> --dry-run` prints every invocation in order with its layer, and runs none.
- `--skip <id> --reason <text>` leaves out one invocation, and `--config-from <commit>` reads the configuration of another
  commit. Both are recorded.
- The agent guard refuses these commands to every agent role.
- Tests cover each failure, retry and `post` combination, a time limit with child processes, an interruption at each point,
  parallel starts, and secret values in output.

## Scope limits

No packaging, publishing or deploying. Runs on one machine, with a local lock.
