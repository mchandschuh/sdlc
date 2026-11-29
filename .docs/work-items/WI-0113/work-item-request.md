# Prepare documentation to modularize AI/LLM usage

# Details

We've started developing our own harness available at ~/src/github/llm repository.

The purpose of this work item is to write a new .docs/ document that highlights the key portions
of the current workflow that are working and to identify how we can automate sections of it without
using claude agents. One goal is to reduce token usage. Another goal is to make portions of the
process deterministic as well as combining multiple inference tool calls into a single process
oriented tool call to reduce tool calls required, thereby reducing token usage.

For example, one idea was to replace the sdlc-planner with an sdlc work-item expand command which
would get auto-invoked and run in the background after sdlc work-item new is run. Perhaps a better name
is sdlc work-item plan --work-item <ID>. We could likewise define a smaller step, such as
sdlc work-item scope that performs complexity analysis and scoping and commits those.

The idea is to break the process down into small modular components where we can define very focused
agents, hopefully cheaper agents, that aim to do a single task very well.

This work item is ONLY writing documentation and highlighting potential ways we can modularize the
process, including increasing the amount of deterministic process while reducing the total number
of tool calls agents need to make to follow the process.