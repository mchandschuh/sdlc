---
title: "BUG: the state script ignores the repository's configuration layers until a session has been launched"
priority: low
authoredBy: claude-code
fromRepository: sdlc
---

## Observed need

Replaces WI-0258, whose plan was written for the configuration files that WI-0283 (configuration layering v2)
replaced. The defect it describes is still present on `master` at bc49b76b2 (sdlc 0.20.0).

Reproduced on 2026-12-28 in a temporary Git repository on `master`, with an empty HOME, no launched session, and a
committed `.sdlc/config.json` holding `{"gates":["echo consumer-gate"]}`:

| Command | Output |
| --- | --- |
| `node scripts/launch.mjs --print-config` | `gates` is `["echo consumer-gate"]`, from the layer `repository` |
| `node .claude/scripts/sdlc-orchestrator-state.mjs gates` | nothing, exit 0 |
| `node .claude/scripts/sdlc-orchestrator-state.mjs config --key gates` | `[]`, exit 0 |

`loadConfig` in `.claude/scripts/sdlc-orchestrator-lib.mjs` merges the stored
`<git-common-dir>/sdlc-orchestrator/config.json` over the built-in defaults. When no session has stored that file, it
returns the defaults alone and reads no configuration layer. An agent or a person who asks for the gates outside a
launched session is told, without an error, that the repository has none.

## Required behavior

- Without a claim configuration and without a stored session configuration, the state script's configuration reads
  (`gates`, `config`, `config --key ...`) resolve the same layers, with the same precedence, as
  `launch.mjs --print-config` does for the repository they run in.
- An invalid layer fails the read with the file and the problems that `launch.mjs` reports; it is never replaced by the
  defaults silently.
- The read writes nothing: no session record, stored configuration or event.
- Tests run the state script and `launch.mjs --print-config` against a temporary repository with no session and compare
  their results, for a valid and for an invalid committed `.sdlc/config.json`.

## Scope limits

- No change to the configuration a launched session records, to its precedence over later file edits, or to the
  configuration a claim records.
- No change to the layers, their order or their schema (WI-0283).
- The former `.claude/sdlc-orchestrator.json` is not read again.
