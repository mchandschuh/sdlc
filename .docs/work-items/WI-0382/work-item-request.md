---
title: Have the upgraded planner write agent-definition text as part of the requirements
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0336
---

## Observed need

The wording of an agent definition decides how well the agent works. Today a planner describes the change and an implementer on a lower
model writes the text. The planner starts on the normal model and asks for the upgrade itself when it rates the work `high`, and changing
an agent definition is not one of its criteria. The owner wants the upgraded planner model to be responsible for the text itself.

## Required behavior

- **Always the upgraded planner.** Dispatch starts the upgraded planner from the first planning run for every work item that changes a
  file of `.claude/agents/`. A marker on the work item decides this, not the planner's judgment. A planner without the upgrade that finds
  such a change stops and sets the marker.
- When no upgrade model is configured, or it equals the normal one, dispatch reports that and does not plan the item on the lower model
  silently.
- **The plan contains the text.** For each changed definition the planning records hold the complete new text or an exact patch, the
  digest of the result and the digest of the version it replaces. The requirement is that the file equals that result.
- **The implementer applies it unchanged.** A test compares the digests. When wording must change, or the file changed on the primary
  branch since, the item goes back to the upgraded planner.
- The strategy reviewer reviews the text: whether it meets the need, contradicts other definitions, or loses existing rules.
- When the text combines several tested drafts, the plan says that the combination is untested, or names the experiment that tested it.
- The planner, strategy reviewer, implementer and reviewer definitions, SKILL.md and the scoring documentation describe this.

## Scope limits

No change to which models are configured. Work items that change no agent definition are planned as before. This item changes agent
definitions itself, so the owner should have it planned by the upgraded planner.

## Order

The owner decided on 2026-12-25 that `dependsOn` also sets the landing order of work items that change the same files, to avoid
conflicts. Keep every entry of this request's `dependsOn` in `work-item.json`, also one that is only about shared files.
