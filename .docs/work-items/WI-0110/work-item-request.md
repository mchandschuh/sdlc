# claude agent to track stability issues

# Details

Prepare a new claude agent that can track stability issues.
We want to review agent logs every (configurable) 5 completed work items.
As part of the review of their logs, we're looking for things that slowed the agents down.
We're looking for things that causes rework. We're looking for work that was performed
that didn't need to be performed while still maintaining a high quality standard.

The goal of this 'sdlc-stability-improver' agent is to run periodically, review agent
logs and the work items they were working on in order to identify how to reduce the
needs-user flag. We don't want to prevent needs-user, sometimes the system requires a
human operator to provide input, but we want to avoid instances where our PROCESS ends
up requiring a human operator. The 'sdlc-stability-improver' has the job of identifying
where our processes are inefficient and requiring human interaction or out of band
processing. We prefer adding deterministic guards and/or improving deterministic systems
where such solutions are possible over adding more inference refinement in hopes of
solving the underlying issue. This requires properly categorizing the behavior and
identifying how we can modify our deterministic/non-negotiable processes to remove
the prior process defect from occurring again.