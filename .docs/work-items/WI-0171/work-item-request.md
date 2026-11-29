---
title: Maintain reverse dependency map
priority: medium
---

# Details

We need to maintain a map of work item => work items that depend on me

Each time we update a work item to depend on another work item, we need to let the dependency
know that we're adding a dependent. This allows us to walk the dependency graph in both
directions