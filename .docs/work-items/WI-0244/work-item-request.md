---
title: Prepare tests to ensure functionality in installed repositories
priority: urgent
---

# Details

These can be manual tests and not automated tests. We want lots of tests that test many use cases of
using sdlc in a different repository. We want to identify gotchas/installation errors/convenience issues/etc.

The goal is for scripts/install.mjs to be run inside the target repository and then that repository has local copies
of the sdlc script its requires to perform its agentic sdlc work. It should also be bound to a specific sdlc tool version.

Another goal is for scripts/launch.mjs (also copied into target repository) to launch everything properly. We need to
support a dedicated sdlc-orchestrator.json configuration for repository specific counts/caps/settings/etc.

This work item needs to prepare a series of work items to test various functionality and to confirm it working as
expected or confirm we require new work item(s) to get it as expected.

We want the user experience to be seamless. We want to support multiple repositories on the same machine at
potentially different versions to avoid potential issues w/ schema and CLI behavior/validation drift. This
is very important.

Determine the complete set of requirements, upgrade to Opus. We may need to define requirement 'classes' and
then open new work items to define actual requirements within each class of requirement, so individual
sdlc-planner instances can focus more on single classes/categories of requirements to ensure completeness.