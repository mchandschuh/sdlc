# sdlc

Schema-first SDLC process definitions and, eventually, a CLI built on top of
[`langgraph-exec`](https://github.com/mchandschuh/langgraph-exec).

## Current seed

This repository contains the SDLC type system under [`schemas/`](./schemas) and
the initial TypeScript/ESM plumbing for the `sdlc` CLI. The implementation
follows the conventions from the `nodejs-cli-pattern` skill. The CLI is
intentionally a small runtime boundary: it currently exposes stable help and
version behavior while leaving command registration and application services
for later work.

The initial seed does **not** include the previous SDLC implementation, CLI,
tests, CUE definitions, generated output, or LangGraph runtime code. The
previous implementation remains at
`/home/michael/.cline/skills/sdlc` as a reference until the migration reaches a
later checkpoint.

## CLI plumbing

The package uses native ESM, TypeScript, and Yarn through Corepack:

```bash
yarn install
yarn build
node ./bin/cli.js --help
node ./bin/cli.js --version
yarn test

# After local registration:
sdlc --help
sdlc --version
sdlc work-item list --work-item WI-0001
sdlc task list --work-item WI-0001
```

The short aliases `-h` and `-v` are equivalent to `--help` and `--version`.
The launcher runs compiled JavaScript from `dist/`; local TypeScript execution
is available through `yarn dev`.

## Installation

```bash
node ./scripts/install.mjs --hooks                        # managed git hooks
node ./scripts/install.mjs --skill ~/.claude/skills/sdlc  # symlink SKILL.md
node ./scripts/install.mjs --no-agents                    # skip the ~/.claude/agents link
```

`--skill <dir>` (or `--skill=<dir>`) creates `<dir>/SKILL.md` as a symlink to
this repository's `SKILL.md`; see `SKILL.md` §7 for details.

Every run also links `~/.claude/agents` to this repository's `.claude/agents/`
(the sdlc agent definitions) unless `--no-agents` is given.

Every run also registers the Git repository it runs in, in the `repositories`
map of `~/.sdlc/config.json`, as `<directory name of the repository root>` =>
`<absolute repository root>`, keeping the rest of the file. A registered
repository can then be used from anywhere with `--repository <name>` as the first
argument, for example `sdlc --repository sdlc work-item new --title <title>
--authored-by <author> --from-repository <repository> --request <file>`; see
`SKILL.md` §2 and §7.

The schema set currently covers:

- work items and work-item assessments;
- task envelopes and task-specific intent/result contracts;
- requirements, references, evidence, and lifecycle vocabulary;
- research, decision, design, implementation, test-strategy, validation,
  review, rework, and delivery tasks; and
- classification and policy-review records.

## Planned direction

The future application will ship a default process catalog and allow repository
or user process directories to be registered, for example through a future
configuration mechanism such as:

```text
~/.sdlc/
./.sdlc/
```

Those processes will be YAML or JSON definitions consumed through the public
`langgraph-exec` package. The application layer will own process registration,
CLI interaction, work-item/task persistence, and status reporting; the process
definitions will own declarative topology and state flow.

That runtime and configuration surface is intentionally not part of this seed.

## Schema validation

The schemas are JSON Schema 2020-12 documents. Validate the complete tree with
the locally installed schema validator:

```bash
HOME="$PWD/.schema-validate-home" env -u SDLC_CONFIG schema-validate \
  --root schemas \
  $(find schemas -type f -name '*.schema.json' -print | sort)
```

The command points HOME at a directory that does not exist and removes
SDLC_CONFIG, so schema-validate does not load the home registry
(`~/.schema-validate/config.json`), which can list another checkout's `schemas`
directory and would make every schema `$id` a duplicate in a linked worktree.

Schema validation establishes static contract evidence only. It does not prove
runtime execution, provider availability, process completeness, persistence,
deployment, or production readiness.
