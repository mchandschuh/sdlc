---
title: Run the bound sdlc version's agents, guard and skill in orchestrator sessions
priority: medium
status: withdrawn
---

## Observed need

Step 8 of the release path forward in .docs/release-methodology.md (WI-0159). After WI-0220, the `sdlc`
command, the hooks and the entry scripts run a repository's bound version, but the agents still come from
one place per machine: the agent definitions from `~/.claude/agents`, the agent guard and the `STATE`
commands inside them through `$HOME/.claude/agents`, and SKILL.md from the `~/.claude/skills/sdlc` link.
An orchestrator session in a repository bound to another version runs another version's agents.

## Required behavior

Must be complete before this work item starts: WI-0159 and WI-0220.

- An orchestrator session started through the resolver (`.sdlc/scripts/launch.mjs`) gets the agent
  definitions and SKILL.md of the repository's bound version.
- The commands inside the agent definitions (the agent guard hook, `STATE`, the dispatch scripts) locate
  the sdlc root of the session's version instead of `$HOME/.claude/agents`, and fall back to it when the
  session was not started by the launcher.
- The work item chooses and records the mechanism, for example Claude Code's `--agents` or `--plugin-dir`
  session options, or an environment variable the launcher sets, after checking what Claude Code
  supports.
- `~/.claude/agents` and the skill link stay as the fallback for sessions started without the launcher;
  the launch.mjs preflight checks the bound version's agents instead of the link when it runs for a bound
  repository.
- SKILL.md and .docs/release-methodology.md describe it.

Tests use a temporary HOME, temporary repositories and stub versions; no real `claude` runs.

## Scope limits

- No change to what any agent is allowed to do, to the guard's rules, or to `sdlc -v`.
- Push nothing and create no tag.
