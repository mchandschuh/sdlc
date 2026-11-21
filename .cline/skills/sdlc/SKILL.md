---
name: sdlc
description: Operate this repository's schema-first SDLC CLI, work-item/task records, readiness gates, receipt-backed mutations, and Git hook workflow.
category: [workflow, schema, validation, git]
tags: [sdlc, task, work-item, yaml, schema, readiness, receipts, hooks]
priority: 1.0
auto_load: false
auto_activate: false
metadata:
  importance: high
  always_load: true
  relevance: Applies when creating, reading, validating, processing, mutating, reviewing, or delivering SDLC work-item and task artifacts in this repository.
capabilities:
  - SDLC CLI command discovery and execution
  - work-item and task lifecycle processing
  - YAML task-envelope authoring and validation
  - readiness-aware task/work-item selection
  - receipt-backed task result and lifecycle mutations
  - repository-local schema and Git hook validation
failure_modes:
  - processing tasks on a branch other than the declared context branch
  - writing task result/status changes without controlled receipts
  - storing task envelopes as Markdown, JSON, or YAML frontmatter
  - confusing processingStatus, task status, and result status
  - treating readiness, schema validation, or local receipts as production evidence
  - creating release tags on a context branch
  - publishing or deploying without explicit authorization
---

# SDLC repository operations

This skill is the operational guide for the SDLC application in the repository
containing this file. Resolve the repository root first and call it
`<sdlc-repo-path>` in all commands:

```bash
git rev-parse --show-toplevel
cd <sdlc-repo-path>
```

Use the repository's Yarn/Corepack project conventions. The compiled CLI is
`node ./bin/cli.js`; `yarn build` must run before relying on newly changed
compiled commands.

## Mandatory local setup

Install or refresh the repository's complete managed Git hook set before
processing task records or relying on pre-commit enforcement:

```bash
cd <sdlc-repo-path>
node <sdlc-repo-path>/scripts/install.mjs --hooks
```

`<sdlc-repo-path>/scripts/install.mjs` is the only supported installer. It installs
uniform wrappers for every hook listed by `scripts/git_hooks.mjs`, is idempotent,
and preserves unmanaged hook content. Do not recreate the removed legacy installer
or edit individual installed wrappers as the normal setup path.

## Build, help, and command discovery

```bash
cd <sdlc-repo-path>
yarn install
yarn build
node ./bin/cli.js --help
node ./bin/cli.js --version
```

The CLI dynamically discovers `src/cli/commands/**/*.command.ts` in development
and compiled command modules in the build output. Use command-specific help before
using an unfamiliar route:

```bash
node ./bin/cli.js work-item --help
node ./bin/cli.js task --help
node ./bin/cli.js task record --help
node ./bin/cli.js task lifecycle status --help
```

Use `--json` for machine-readable responses. Response objects with a persisted
schema must use the schema identifier emitted in their `schema` property.

## Read-only discovery and validation

The following commands inspect repository records without mutating them:

```bash
node ./bin/cli.js work-item list --json
node ./bin/cli.js work-item list --work-item WI-0040 --json
node ./bin/cli.js task list --work-item WI-0040 --json
node ./bin/cli.js task validate --task WI-0040-20000000 --json
node ./bin/cli.js work-item validate --work-item WI-0040 --json
```

`work-item validate` validates the work-item record, materialized task envelopes,
selected task payloads, lifecycle metadata, dependencies, references, branch
context, and version policy. Validation is read-only. A passing result proves
static/local contract evidence only; it does not prove implementation correctness,
provider behavior, deployment, completion eligibility, or production readiness.

Run the repository schema audit after schema or structured-object changes:

```bash
node ~/.cline/skills/sdlc/bin/dev.js schema validate
```

The audit command uses the skill-owned registry. When authoring or checking a new
repository schema directly, also validate it against the repository-owned `schemas/`
root with the installed `schema-validate` executable.

## Work-item branch lifecycle

Work-item records declare `context.mergeTarget.branch` and `context.branch.name`.
The supported processing sequence is:

1. On the declared merge target (`main` or `master`), complete and commit planning.
2. Validate the work item and remediate all findings:

   ```bash
   node ./bin/cli.js work-item validate --work-item WI-0040 --json
   ```

3. From the merge target, start the work item:

   ```bash
   node ./bin/cli.js work-item start --work-item WI-0040 --json
   ```

   This creates/switches to the declared context branch, records
   `context.branch.created: true`, and commits that transition.
4. Process existing task records only on the context branch.
5. Commit each implementation, review, validation, and delivery task separately
   using its declared `governance.commitSubject` and required commit-body sections.
6. Revalidate the work item before merging the context branch into the primary
   branch.
7. Only on the primary branch may an authorized delivery procedure create an
   annotated release tag. Never tag the context branch.

Preserve unrelated worktree changes. Do not reset, clean, restore, force-push,
pull, merge, or rebase around unexpected changes without explicit authorization.

## Readiness and next selection

Readiness is a current, read-only processability decision. It is not completion,
implementation correctness, approval, or production readiness.

```bash
node ./bin/cli.js work-item readiness --work-item WI-0040 --json
node ./bin/cli.js task readiness --task WI-0040-20000000 --json
node ./bin/cli.js work-item next --json
node ./bin/cli.js task next --work-item WI-0040 --json
```

Work-item readiness checks structural validity, materialized planning/task records,
explicit work-item dependencies, branch/worktree state, and references. Task
readiness additionally checks task lifecycle state, parent readiness, task
dependencies, required paths/inputs, and context branch state. Only `complete`
satisfies an explicit dependency. Terminal tasks such as `complete` and
`superseded` are not selected for processing.

## Task record and lifecycle mutations

Use the controlled task command rather than directly editing task result or status
fields:

```bash
node ./bin/cli.js task record \
  --task WI-0040-20000000 \
  --result '{"status":"implemented"}' \
  --status active \
  --json
```

`--result` accepts exactly one JSON/YAML object, either inline or as an existing
regular file path. Arrays, scalars, null, malformed content, unreadable paths, and
multi-document YAML are rejected. There is no `--result-file` option.

Read the task lifecycle status without changing it:

```bash
node ./bin/cli.js task lifecycle status --task WI-0040-20000000 --json
```

Keep these values independent:

- envelope `processingStatus` describes host processing;
- task `status` is selected by the task-specific lifecycle metadata;
- result `status` describes task output and is not a lifecycle transition.

The lifecycle service reads `x-sdlc-task-lifecycle` from the selected task schema
for valid statuses, transitions, result presence, allowed paths, required paths,
and forbidden paths. Do not hard-code task-type lifecycle rules in commands.

## Receipt-backed mutation boundary

Result and lifecycle-status changes are receipt-backed mutations. Receipts are
stored at:

```text
.docs/work-items/<work-item-id>/.sdlc/receipts/*.json
```

Receipts use the persisted schema:

```text
https://schemas.handschuh.dev/sdlc/cli-task-mutation-receipt/v1
```

and hash identifier:

```text
sdlc/cli-task-mutations-receipt-hash/v1
```

The receipt binds task identity, operation, changed paths, status transition,
reference `HEAD`, exact task-file bytes, canonical task data, UTC timestamp, and
receipt hash. Filenames use:

```text
YYYYMMdd_hhmmss_<task-type>_<status-at-end-of-receipt>_<receipt_hash>.json
```

Do not manually edit result/status fields and expect the hook to authorize them.
Pre-processing intent-only edits may be allowed while a task was and remains
planned and has no prior mutation receipt. Once processing begins, protected task
mutations require receipt coverage.

The local pre-commit hook compares `HEAD` and Git-index task/receipt bytes and
blocks unreceipted protected mutations before ordinary work-item validation. This
is local defense in depth, not hosted merge authority or tamper-proof security.

## Task artifact format

Every persisted task record is a standalone YAML document with a `.yaml` extension
containing one complete `sdlc/task-envelope/v1` object. It must contain the common
envelope fields and a nested `task` object with:

- `task.taskSchema`;
- `task.intentSchema`;
- `task.resultSchema`;
- task-specific `task.intent`; and
- task-specific `task.result`.

Do not add Markdown headings, frontmatter, prose, JSON wrappers, or undeclared
metadata to task files. JSON Schema files remain `.schema.json` files under
`schemas/<family>/v<major>/` and are not task-instance YAML.

## Schema authoring

Every new persisted, serialized, or exposed object requires a versioned JSON
Schema 2020-12 document under the repository's `schemas/` tree:

```text
schemas/<high-level-object>/v<major>/<descriptive-name>.schema.json
```

Use a stable `$id` under `https://schemas.handschuh.dev/sdlc/`, prefer closed
objects with `additionalProperties: false`, include representative root examples,
and validate both the schema and an instance before committing. CLI response
contracts use the `sdlc-cli-<response-name>` family; task payload contracts use
the `sdlc-task-<task-type>` family.

## Delivery and release boundary

Delivery is separate from implementation and validation. Before a release:

```bash
yarn typecheck
yarn build
yarn test
node ~/.cline/skills/sdlc/bin/dev.js schema validate
node ./bin/cli.js --version
node ./bin/cli.js work-item validate --work-item <id> --json
```

Calculate the next SemVer from the highest reachable annotated tag and completed
work-item `versionSuggestion` impact. Update the sole package version source only
when the delivery task authorizes it. Merge the context branch into `main` or
`master` first, create the annotated tag at the primary tip, and push only when
the user or delivery procedure explicitly authorizes publication. Do not claim
package publication, deployment, hosted enforcement, completion eligibility,
provider correctness, or production readiness from local checks.

## Evidence boundary

Schema validation proves structural contract conformance. CLI tests prove the
covered local behavior. Readiness proves current local processability. Mutation
receipts prove the declared local task-byte/reference relationship. Git hooks prove
local enforcement for the covered staged paths. None of these alone proves actor
identity, hosted merge authority, provider behavior, deployment safety, business
success, completion eligibility, or production readiness.