---
title: Use haiku planner/implementator when complexity/level-of-effort is low
priority: urgent
authoredBy: michael
fromRepository: michael
---

# Details

If the work item is simple we can use simpler agents. We'll use haiku. We'll keep the strategy-reviewer as sonnet.
This requires a pre-planning step in the <work-item>-planning branch where we run sdlc-work-item-scorer agent that
scores the complexity. Research software complexity scoring and include documentation as part of this work item
regarding how sdlc-work-item-scorer scores a work item's complexity/risk/level-of-effort. There may be another
scoring work item in this repository. Ensure we're not duplicating work, and also ensure we're in alignment.
If there's a conflict, raise a question to the human operator. This work item is considered complete when we
have a step on the work-item planning branch that runs before sdlc-planner via sdlc-work-item-scorer, and its
job is to provide scoring of the work item. If necessary we can modify work-item.schema.json to a new version
to support persisting the score. It needs to be a complex scoring system capable of custom named keys for
future growth and we can document default score keys, such as a complexity/risk/levelOfEffort, but by keeping
it as a kvp object, other repositories can add their own scoring to influence how we process the work item