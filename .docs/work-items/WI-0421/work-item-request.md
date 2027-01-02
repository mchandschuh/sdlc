---
title: Improve .docs/repository-guidelines.md documentation
priority: urgent
authoredBy: michael
fromRepository: sdlc
---

# Details

Agents currently are viewing a ROADMAP-N entry as too small. The goal of a ROADMAP-N entry is
really a milestone. We should allow for MILESTONE-N as well. If this document doesn't have a
schema, we need to create a well documented schema. ROADMAP-N and MILESTONE-N are intended to
be decomposed into individual work-items aimed at accomplishing the stated objective. If an
agent is instructed to process a ROADMAP-N or MILESTONE-N item, it's task is to perform the
required planning/design/research work in order to increase confidence that the ROADMAP-N
and/or MILESTONE-N item is completed correctly, following repository conventions and best
practices in the domain of the repository, including the use of programming language and
tools available to the agent, including open source/free packages available via package
managers.

From the user: Ideally a work item can be created to plan a ROADMAP-N or MILESTONE-N item,
and that work item's output defines whatever is required. If the item is small enough (see
scoring) then we can produce work items directly. If the item is medium sized, we may require
high level planning that creates work items that cover domains of the solution, that then
create additional work items to implement focused features/requirements/etc. Right now we're
still in the planning stages of this roadmap/milestone plan/design/implement capability, and
we're only producing documentation of vision/intent. If some of the referenced materials
don't belong in repository-guidelines.md schema documentation, such as the longer term
vision of the repository-guidelines document/capability, then add additional documentation
under .docs/roadmaps-and-milestones/** where we can capture the repository's long term
vision, some initial planning, constraints, and considerations to take into account.
