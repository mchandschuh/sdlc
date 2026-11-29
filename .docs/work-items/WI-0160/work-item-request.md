---
title: Support merging work-item as-is w/ passing gates w/ new work item added
priority: medium
---

# Details

Sometimes a work item is much larger than we expected.
We require a process to stop implementing a work item, merge the valid/correct work
that has been completed and create a new work item to continue the work under a new
work item. For example, WI-0060 is updating the sdlc CLI help system which can
continuously have work added to it as new commands are added/updated. We require a
mechanism to effectively split a work item, complete/wrap up what is already implemented
and continue the rest of the work under a new work item ID