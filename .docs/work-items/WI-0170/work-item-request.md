---
title: Move .docs/process-reviews/state.json to ~/.sdlc/steward/state.json
priority: urgent
---

# Details

The purpose of this change is to fix the install.mjs issue when run in a new repository where we're updating sdlc repository
state. We should be able to run install.mjs in any repository without impacting the sdlc repository at all