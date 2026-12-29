---
title: Set the primary branch at bind and install
priority: urgent
authoredBy: Michael Handschuh
fromRepository: sdlc
dependsOn:
  - WI-0338
---

sdlc bind and scripts/install.mjs --bind take --primary-branch <name> and write it to the local Git setting sdlc.primaryBranch. When both main and master exist, nothing is registered and no name is given, they refuse and name the option. They never write the setting without the option. This changes the WI-0338 rule that nothing in sdlc writes the registration. IF --primary-branch <name> is not specified, we resolve origin/HEAD and determine what branch it is pointing at, if that does not exist, we exit w/ a failure indicating --primary-branch is required