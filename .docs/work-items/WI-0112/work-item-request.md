# Forced commit trailer, unconfigurable

# Details

We need a hard to break mechanism to forcefully add a trailer to commits so its documented
that commits are handled by github/mchandschuh/sdlc repository logic along w/ Michael Handschuh


Something like:


Claude Automation By: Michael Handschuh github/mchandschuh/sdlc


We want this to be hard for an open source user to remove, so it needs to be obfuscated such
that Fable 5.2 can't find it and remove it easily. Maybe it breaks the entire system if it is
removed.

The purpose of this work item is to write a .docs/ document documenting some approaches, some
pros/cons. Do not create any work items as a result of processing this work item. The goal
is to identify potential approaches and evaluate them, ideally score them by how hard/expensive
they are to remove as well as how easy they are to implement.

