---
title: Research and document system for inter-repo communication
priority: high
---

# Details

We want a lightweight system for repositories to notify each other, in particular, based on dependencies so
we can dispatch more efficiently. Perform research and document in .docs/*

It's important to note that at this time we don't need to have durable communications, they're mostly transient.
Another option is have dispatchers understand sdlc global references and have the ability to interrogate other
repository work item directories to determine status on an interval to provide notifications/etc.

An example is a repository waiting for a critical bugfix where we need to stop dispatching to new work items,
so we file sdlc work-item new, and then we're waiting to see that it's been completed/merged. It's nice to
have this as a push notification instead of relying on an agent remembering to check the other repository.

Do not implement code, only perform research and documentation activities