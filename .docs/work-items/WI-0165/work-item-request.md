---
title: Update work item priority
priority: high
---

# Details

Supports sdlc work-item update-priority --priority <priority>
that updates the priority in work-item-request.md and work-item.json.

We need to be smart enough to look for branches/work trees/etc and to perform this
as atomically as possible on the master branch as well as on the work tree branch