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

## Machine default follows the latest installed version

Support configuring the machine default (the bundle that ~/.sdlc/current.json
names, used when no repository binding or SDLC_BUNDLE chooses one) to be the
latest installed version. When configured, installing a newer version makes it
the machine default without a manual 'sdlc use'. Today current.json is written
only when it does not exist. Planning must define which bundle is latest when
several installed bundles have the same version.
