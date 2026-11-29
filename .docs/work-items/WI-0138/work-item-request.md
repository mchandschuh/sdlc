---
title: Support creating work items from different directories
priority: urgent
---

# Details

We want a directory listing of repositories.
When we run ./scripts/install.mjs in a new repository we want to update ~/.sdlc/config.json
It can maintain a map of repositories: { name => path }
With this information we can accept a --repository command line argument that runs sdlc
as if it were in that repository. This is aimed at allowing other repositories to add bug
requests to other repositories. For example, if ~/src/github/llm runs into a bug using the
sdlc tool, it can do 'sdlc --repository sdlc work-item new --title <bug> --request <request --priority <priority>'
and then the sdlc claude agent swarm eventually gets to it.

The goal of this task is to support the initial --repository option that must be specified immediately following
the sdlc command as it selects where we're running sdlc.
