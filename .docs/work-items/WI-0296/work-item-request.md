---
title: merge-train needs to track already checked branches
priority: medium
authoredBy: michael
fromRepository: sdlc
---

# Details

If merge-train has determined that it cannot safely merge a branch, it doesn't need to
keep checking on each invocation. Let's track some temp terminal session state so it can
auto clear, and also require auto-clearing once every 3 days by default (provide --clear-state-every-n-minutes option)
so we can override the 3 day default.