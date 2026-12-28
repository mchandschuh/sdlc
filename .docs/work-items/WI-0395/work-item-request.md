---
title: Restrict agentic access to directories in alignment with their expected duties
priority: medium
authoredBy: michael
fromRepository: sdlc
---

# Details

We had a steward running in the llm repository write directly to sdlc's master branch and did not make a commit
which had the effect of blocking merges in the sdlc repository. Perform sufficient research of each agent's role
to determine the paths an agent is allowed to write to. Review event logs and the like to determine which paths
make sense for each agent. Some require work tree access, some require /tmp access, etc. Agents rarely (if ever?)
require direct write access to the ~/src/github/sdlc master checkout. When we launch agents, we can configure their
allowed write paths according to the owned paths as well as other working paths that they may require. We need to
consider patterns for updating sdlc records, such as work-item.json, task files, etc as well. We want this to be
easy to expand in case we make a mistake and agents start failing as well. This feature of directory restrictions
should be on by default but also easy to turn off on a per repository basis. Include an sdlc command to disable
the feature. It can write to home directory repository override of configuration, if it has already been implemented,
and if not, it can write directly to the local config in the repository's directory. Ensure the plan complies with
other patterns and conventions in this repository. We're moving towards using sdlc commands instead of scripts
for launching and managing the agents of sdlc, and as such, launching the agents after this work item requires
a new command (or use of an existing command) to launch the agents along w/ the specified write restrictions.
There's another work item that aims to provide configuration for the agents model so the defaults in the agent
definitions can be overriden. The new sdlc command for launching an agent should additionally accept a model
and thinking parameter. Consider impacts of accepts a token max/timeout as well, but don't implement them.
This is initial research to be performed only during the planning stages to assist with a proper design and to
provide breadth to the future CLI API surface area of the command to launch an sdlc agent. The dispatcher will
need to invoke this command when launching agents as well moving forward.