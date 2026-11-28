# doc: list the work-item data and task data commands in SKILL.md

## Observed need

WI-0045 adds two read-only commands, `sdlc work-item data --work-item <id> --path <json-path>` and
`sdlc task data --task <task-id> --path <json-path>`. Its review (task WI-0045-30000000, finding
WI-0045-30000000_FIND-003) found that SKILL.md section 2, "Current CLI boundary", lists every
registered command family but not these two. The implementation result records the gap as a
limitation, because SKILL.md was outside the WI-0045 implementation task's ownedPaths.

Agents load SKILL.md as their operating guide. The sdlc-reviewer and sdlc-implementer definitions
already tell agents to read trace data with `sdlc task data` and `sdlc work-item data`, so the guide
and the agent definitions disagree about which commands exist.

## Request

After WI-0045 is merged, add `work-item data` and `task data` to the SKILL.md command table and the
read-only check examples, with their path contract: an absolute JSON Pointer path (RFC 6901 `~0`/`~1`
escapes) over object properties only, no array indexing or JSONPath syntax, and task paths that start
with `/intent` or `/result`. Also document the output modes: the selected value as JSON by default,
and the `sdlc-cli-data/v1` response with `--json`.
