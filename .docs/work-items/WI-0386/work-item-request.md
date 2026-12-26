---
title: sdlc upgrade command
priority: medium
authoredBy: michael
fromRepository: sdlc
---

# Details

We need to add an 'sdlc upgrade' command that upgrades the repository to the latest
tagged version of sdlc. Provide an option to check the local machine copy, otherwise
it should check the github for latest tag version. Include a config option to default
to local machine version available in ~/.sdlc/config.json and the repository's
.sdlc/config.json. The primary reason for this is simplicity on machines that develop
sdlc locally, but the regular defaults are for users who download sdlc from github