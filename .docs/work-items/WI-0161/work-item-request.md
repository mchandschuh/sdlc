---
title: Prevent needs-user items from blocking dispatch
priority: medium
---

---
title: Prevent needs-user items from blocking dispatch
priority: medium
---

# Details

Sometimes the sdlc-orchestrator is blocked while waiting for a human to answer a question.
This currently blocks dispatch to other agents whichs slows down processing. Develop a plan
and a fix to ensure dispatch can proceed and not be blocked because the sdlc-orchestrator is
waiting for a human to answer a question. If there's multiple valid ideas, raise a question
to the human operator to make a decision on the best path forward before committing to a
direction. We want this system to be able to evolve in multiple ways, including human
mailbox feature and automated dispatch, as well as isolated agents dispatched by individual
sdlc cli invocations running in their own dedicated/disposable processed via ~/src/github/llm.

Let's make sure the plan developed here is in line with this repository's future vision.

NOTE: Choose Decision C. We wait for WI-0123 before completing this work item. Ensure it
is properly recorded as a dependency.
