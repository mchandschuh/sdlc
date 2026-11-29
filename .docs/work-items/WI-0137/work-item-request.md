---
title: Prepare work items to ensure tests can run in parallel
priority: medium
---

# Details

Some tests require no other full suite runs to be running. Our test suite shouldn't have this.
We should be able to run the full suite concurrently.

Prepare a new set of work items focusing on groups of offenders. Include a solution for each group
to avoid the concurrency issue.