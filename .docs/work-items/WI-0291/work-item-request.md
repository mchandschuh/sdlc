---
title: Research/prepare a plan to transition scripts to sdlc commands
priority: medium
authoredBy: michael
fromRepository: sdlc
---

# Details

We currently have many scripts that are part of dispatch/automation. These scripts should
really be invoking sdlc or sdlc-dev CLI. sdlc-dev is for commands that are only for the development of
the sdlc repository. sdlc CLI is for commands used in software automation as well as work item
management. Prepare documents under .docs/transition-scripts-to-sdlc-commands. Perform a full review/inventory
of all the scripts. Determine if they should be sdlc or sdlc-dev commands instead. For example,
scripts/install.mjs can't be an sdlc command as it's run in order to install sdlc onto a local
machine's repository. Produce a table of recommendations w/ rationale for where the command belong
or if not change is to happen.