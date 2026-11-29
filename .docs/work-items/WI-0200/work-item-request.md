---
title: Script to poll human-questions for human operator to monitor
priority: medium
---

# Details

We want a script (take into account scripts/install.mjs and running in other repositories) that
a human operator can run in order to poll the human-questions wherever they may be, including work trees.
The idea is for the script to provide a prioritized view of what questions require answering, surface
them to the human operator, allowing the human operator to make a decisions, and have that decision impact
dispatch operations in order to unblock common issues or provide answers to the agent swarm to inform
the work that they're doing. This work item depends on the human-questions feature being complete.

If this work item additionally requires additional sdlc cli commands, we can create those work items
as well and make this work item dependent on the sdlc cli commands it requires in order to function
properly