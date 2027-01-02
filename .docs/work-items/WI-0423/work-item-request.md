---
title: Ensure sdlc ref resolve --ref WI-NNNN works with work items in written state
priority: medium
authoredBy: michael
fromRepository: langgraph-exec
---

# Details

In this case the reference is valid even without the presence of a work-item.json document,
but sdlc work-item ref resolve --ref WI-NNNN fails saying it's an invalid reference despite
the presence of work-item-request.md. This reference should resolve correctly.

We may run into issues in determining the result schema, raise such questions w/ recommendations
to the user during the planning phase before passing off to the strategy-reviewer.