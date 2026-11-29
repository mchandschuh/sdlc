---
title: Document methodology to improve planning context
priority: medium
---

# Details

Research and document ideas for a new pre-planning step to identify potential implementation issues
and correlations/other areas of the codebase that require attention. We currently have the
SDLC-TEST-TRACE marker system linking individual test cases to their test-strategy tasks in
their respective work items. Work items themselves also define their dependencies which allows
for a sort of tracing. A pre-planning step can be conditionally run when we suspect that the work
item may impact other areas of the codebase, and we can perform these searches/traversals in order
to identify areas of interest. This can produce a report in the work item directory that sdlc-planner
can consult to determine if those areas of concern require additional requirements or even new work
items that may need to be addressed before the current work item being planned can be planned or
implemented completely.