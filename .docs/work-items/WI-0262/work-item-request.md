---
title: Support sdlc-integrator per mergeTarget branch
priority: urgent
authoredBy: michael
fromRepository: sdlc
---

# Details

the only reason why we limit the number of sdlc-integrator agents is due to locks on master.
if we have multiple mergeTarget.branch in the set waiting for merge then we can have multiple
sdlc-integrator. We still take locks and ensure one-at-a-time.

sdlc-orchestrator.json needs its integrator cap updated to integratorPerTarget=1 as well.