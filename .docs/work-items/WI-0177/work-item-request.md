---
title: "gate-run: forwarded signals end only the shell and leave the gate running"
priority: low
---

## Observed need

Found by the round 1 review of WI-0108 (`STATE gate-run`, branch WI-0108-limit-concurrent-gate-runs, tip 2e99612).

`gate-run` runs its command with `spawn(command, { shell: true })` and, while the command runs, forwards
SIGINT, SIGTERM and SIGHUP with `child.kill(signal)`. The child is `/bin/sh`, which on this host is dash, and
dash does not `exec` the last command of `sh -c`: the gate (for example `yarn test`) is a grandchild of
`gate-run`. A forwarded signal therefore ends only the shell. The reviewer reproduced it in a temporary
repository: `gate-run --command 'sleep 47; echo done'`, then `kill -TERM <gate-run pid>`; `gate-run` exited
143 and removed its turn file, and `sleep 47` kept running, orphaned. A gate interrupted this way keeps using
the host while its turn is free, so more than `gateConcurrency` gates can run at once. The WI-0108
implementation result's limitation says these signals are "forwarded to the command", which is not what
happens under dash.

The same review found that the signal branch of `gate-run`'s exit status (128 plus the signal number when the
shell itself is ended by a signal) is not exercised by the WI-0108 test WI-0108-10000000_TC-GATE-KILLED-BY-SIGNAL
on this host: dash reports a gate killed by SIGKILL as exit code 137, not as a signal, so replacing that branch
with `return 0` leaves all six tests of tests/orchestrator-gate-run.test.ts passing. The branch itself works
(a command `kill -9 $$` makes `gate-run` exit 137), but no test would notice if it stopped working.

## Required behavior

- A signal that `gate-run` forwards while its command runs reaches every process of the command, not only the
  shell, so an interrupted gate does not keep running after its turn is freed.
- A test proves that `gate-run` exits with 128 plus the signal number, and never 0, when the process it started
  is itself ended by a signal, and that a forwarded SIGTERM leaves no process of the command running.

## Scope limits

No change to the limit, the turn files, the configuration key, the event fields or the agent definitions of
WI-0108. No retries and no wait timeout.
