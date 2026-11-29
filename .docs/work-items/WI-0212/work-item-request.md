---
title: Improve scope-request
priority: medium
---

# Details

We need to be able to support dynamic requests to elevate scope, including forbidden file writes.
See the behavior observed in WI-0135 where we need to modify a test that was forbidden but for
a really good reason, so it should be able to be handled via the scope-request functionality.

Identify potential other causes of scope-request and properly plan and implement those as well
If this work item grows too large during planing, create new, smaller work items for each
piece of the entire plan.