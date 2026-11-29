# BUG: unlock releases an orchestrator lock that another agent holds

## Observed need

Repository: sdlc, 2026-11-29. Sources: the orchestrator event log and the final report of the implementer of
WI-0086.

| Time | Event |
| --- | --- |
| 02:09:31.249Z | `lock` main-checkout, taken by the implementer of WI-0084 |
| 02:09:35.278Z | `lock-refused` main-checkout for the implementer of WI-0086, held by WI-0084 |
| 02:09:37.831Z | `unlock` main-checkout |
| 02:09:38.165Z | `unlock` main-checkout |

The implementer of WI-0086 sent three calls in one batch: take the lock, run the start command, release the
lock. The take was refused, the start command ran anyway and failed because the primary branch had just
moved, and the release answered `released: true`. One of the two `unlock` events is that release; the log
cannot say which, because an `unlock` event records neither the caller nor whether anything was released.

`releaseLock(root, name)` in `.claude/scripts/sdlc-orchestrator-lib.mjs` takes no owner, and the `unlock`
command of `.claude/scripts/sdlc-orchestrator-state.mjs` passes none. Any agent can therefore release the
main-checkout lock, the integrator lock or the steward lock while another agent holds it. One occurrence; no
damage, because the start commit of WI-0084 (cb6a757) had already landed.

## Required behavior

`unlock` releases a lock only for its holder. The caller identifies itself as it did when it took the lock
(the owner, and the work item where the lock records one). When the lock is held by someone else, the command
releases nothing, names the holder, exits with the refusal status, and writes an `unlock-refused` event.

Every `unlock` event records the caller and whether a lock was released. Releasing a lock that is free
reports that nothing was released and is not an error.

The agent definitions that release a lock pass their identity. The existing handling of a stale lock, and the
user's way to release one, keep working.

Tests cover a release by the holder, a refused release by another owner, a refused release by the same agent
type for a different work item, and a release of a free lock.

## Scope limits

Taking a lock, the stale-lock rules and claims do not change. Whether an agent may run a command after a
refused lock is the agent's definition and is not part of this request.
