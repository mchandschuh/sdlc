---
title: "BUG: [installer] A launch from an installed bundle cannot start while ~/.claude/agents links into the sdlc checkout: load the bundle's agents with --add-dir"
priority: urgent
authoredBy: claude
fromRepository: personal-tracker
---

## Observed

In `personal-tracker`, bound to bundle `0.16.0-f00e27d5ae32`, on a machine where the sdlc repository's own orchestrator runs from its checkout:

```bash
cd <a bound repository>
node "$HOME/.sdlc/$(node -p "require('./.sdlc/binding.json').sdlc.id")/scripts/launch.mjs --dry-run
# launch: cannot launch:
#   - ~/.claude/agents is a link into the sdlc checkout ..., and a launch from an installed bundle writes its agent copies there; remove the link with: rm ~/.claude/agents
# launch: error: claude was not started.
```

A launch from the sdlc checkout requires that same link (`~/.claude/agents is not linked to <dir>; run: install.mjs --link-source`). So on one machine either the sdlc repository's own orchestrator can be launched or a bound repository's, never both. `sdlc doctor` exits 1 in every bound repository for the same reason. No bound repository on the sdlc developer's machine can run its orchestrator.

## Cause

A bundle launch loads its agents by writing version-suffixed copies of the bundle's definitions into `~/.claude/agents` (WI-0284). That makes the user's agents directory shared, written state, which collides with the legacy directory link.

WI-0284 recorded a spike with the real Claude Code: definitions reachable only through `claude --add-dir <bundle>` start with `--agent`, resolve as subagents, run their PreToolUse hook, keep the entry agent's `Agent(...)` allowlist, and win against a same-named definition in `~/.claude/agents`. It was not selected only because a same-named definition in the repository's own `.claude/agents` wins against them.

## Confirmed with the real Claude Code

Run on 2026-12-04 with Claude Code 2.1.335, from an empty Git repository as the working directory, with one probe agent definition that exists nowhere else:

```bash
S=$(mktemp -d); mkdir -p "$S/bundle/.claude/agents" "$S/flat" "$S/work"
cat > "$S/bundle/.claude/agents/probe-entry.md" <<'AGENT'
---
name: probe-entry
description: Probe agent for an add-dir test.
tools: Read
model: haiku
---
You are the probe agent. Whatever you are asked, reply with exactly: PROBE-ENTRY-LOADED
AGENT
cp "$S/bundle/.claude/agents/probe-entry.md" "$S/flat/"
cd "$S/work" && git init -q .
P='-p --model haiku --no-session-persistence --max-budget-usd 0.3'
claude $P --add-dir "$S/bundle" --agent probe-entry "who are you?" < /dev/null
#   PROBE-ENTRY-LOADED
claude $P --add-dir "$S/bundle/.claude/agents" --agent probe-entry "who are you?" < /dev/null
#   --agent 'probe-entry' not found. Available agents: ...
claude $P --add-dir "$S/flat" --agent probe-entry "who are you?" < /dev/null
#   --agent 'probe-entry' not found. Available agents: ...
```

So `--add-dir <dir>` makes the definitions of `<dir>/.claude/agents` available to `--agent`. The directory to name is the one that holds `.claude/agents`, not the agents directory itself and not a directory that holds the definition files directly. An installed bundle already has that shape: `<home>/<id>/.claude/agents`.

Not established by this probe: subagent resolution, the guard hook, the `Agent(...)` allowlist (WI-0284's spike covers those), and what else of the named directory the session loads.

## Required behavior

1. A launch from an installed bundle starts `claude` with `--add-dir` naming the directory of the bound bundle from which Claude Code resolves that bundle's agent definitions (a directory that holds `.claude/agents`; today `<home>/<id>` has that shape), and `--agent sdlc-claude-entry` with the plain name. It writes nothing to `~/.claude/agents`, and neither reads nor checks whether that path is a link.
2. The agent definitions stay in the installed bundle only. Nothing is written to the repository: no copies, no links, no `.gitignore` or `info/exclude` entry for agents.
3. The launch refuses, with one line that names each file and the fix, when the repository's own `.claude/agents` holds a definition with the name of a bundle agent, because that definition would be used in place of the bundle's.
4. The planner establishes by test with the real Claude Code, and records, what else `--add-dir <bundle>` brings into the session (instruction files, skills, settings, commands of that directory) and what file access it grants, and shapes the directory so that only what is intended is loaded. If the bundle root brings in more than the agents, the bundle gets a directory that holds only what the session should load, and `--add-dir` names that.
5. The version-suffixed copies and the name rewriting that exists only for them (the suffix on `name:`, on the entry agent's `Agent(...)` list, on the guard hook's `--agent` value, and the added instruction to suffix a start entry's agent) are removed. Suffixed copies that earlier launches left in `~/.claude/agents` are removed by `sdlc migrate` and reported by `sdlc doctor`.
6. `sdlc doctor`'s `agents` line no longer fails for a `~/.claude/agents` link into a checkout; it reports instead whether the bound bundle's agent definitions are present and whether the repository shadows any of them. A launch from a source checkout is unchanged.
7. Two repositories bound to two bundles, launched at the same time, each run their own bundle's agents.
8. README.md and SKILL.md describe the launch as implemented.

## Reproduction

```bash
ls -l ~/.claude/agents                       # a link into the sdlc checkout's .claude/agents
cd <a repository bound with install.mjs --bind>
"$HOME/.sdlc/bin/sdlc" doctor                # agents: ... is a link into the sdlc source checkout ...; exit 1
node "$HOME/.sdlc/$(node -p "require('./.sdlc/binding.json').sdlc.id")/scripts/launch.mjs" --dry-run
#   launch: cannot launch: ... remove the link with: rm ~/.claude/agents
#   launch: error: claude was not started.
```

Both commands were run in `personal-tracker` on 2026-12-04 with these results.

## Proposed test cases

In new files under `tests/install/`, with a temporary HOME, a stub `claude` that records its arguments and environment, and no network.

| Test case | Setup | Expected |
|---|---|---|
| TC-LAUNCH-ADD-DIR | Bound clone; bundle launch | The stub is started with `--add-dir <the bundle's agents root>` and `--agent sdlc-claude-entry`; `~/.claude/agents` does not exist afterwards. |
| TC-LAUNCH-WITH-LEGACY-LINK | As above, with `~/.claude/agents` a link into a fixture checkout | The launch starts; the link and the checkout's files are byte-identical afterwards. |
| TC-LAUNCH-WRITES-NOTHING | Bundle launch and a launch dry run | No path under `~/.claude`, and no tracked or untracked path of the repository, is created or changed. |
| TC-LAUNCH-SHADOWED | The repository tracks `.claude/agents/sdlc-planner.md` | The launch exits non-zero with one line naming the file; the stub is not started. |
| TC-LAUNCH-TWO-BUNDLES | Two clones bound to two bundles | Each stub is started with its own bundle's directory. |
| TC-MIGRATE-SUFFIXED-COPIES | `~/.claude/agents` holds suffixed copies of an earlier launch and one unrelated agent file | `sdlc migrate` removes the copies, records them, and leaves the unrelated file; `doctor` reported them before. |
| TC-DOCTOR-AGENTS | Bound clone with the legacy link; a clone that shadows an agent | `agents: ok` for the first; a line naming the shadowing file and exit 1 for the second. |
| TC-ADD-DIR-REAL (manual, recorded) | The real Claude Code with `--add-dir` of the chosen directory | The entry agent starts, a subagent resolves, the guard hook runs with the plain `--agent` value, and the recorded list of what else the directory loaded is empty or intended. |

## Out of scope

- How the sdlc repository itself is developed against an installed sdlc (WI-0295), except that this request removes the need for the bundle launch to care about the legacy link.
- The models of the agents.
