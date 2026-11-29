---
title: Add dependsOn to work-item-request.md frontmatter
priority: medium
---

# Details

Sometimes we know ahead of time what the dependencies are and we can track them via a --depends-on CLI option
to sdlc work-item new. We can take these dependencies into account when performing dispatch operations so
we perform planning in the correct order. We also need to ensure that our sdlc-planner reviews recent work
items to attempt to resolve missing dependencies that weren't notated when adding the work item