---
title: Add a pre-plan acceptance stage
priority: medium
---

# Details

DependsOn: WI-0150

Now that other repositories/agents can add work items into sdlc, we need a mechanism
for checking whether or not that work item provided -should- be implemented.

The purpose of this work item is prepare a full plan (multiple work items)
in order to implement a work item acceptance stage.

Some ideas to consider are repository vision/scope/bounds/constraints/etc and how
a repository own can communicate/maintain/evolve these guidelines. Some requests
will be outside the scope/bounds of the repository and should resolve by the
work-item-request being rejected instead of accepted.

As part of this work item, produce documentation in .docs/work-item-request-acceptance/*
and reference the documentation in the subsequent sdlc work-item request new calls.

Be thorough, ensure its easy to use and understandable, as well as easy for a repo
owner to easily determine the current future vision/roadmap/etc.

Limit the created work items to a medium size scale to keep each work item small.
Include a note in each created work-item-request.md to keep its output to a medium,
and if necessary, create additional work items to avoid large work items