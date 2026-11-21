# SDLC schema conventions

## Task lifecycle metadata

Task-specific schemas declare lifecycle behavior with the root
`x-sdlc-task-lifecycle` object. The common task envelope owns identity,
routing, `processingStatus`, and the selected task wrapper; each task schema owns
its task-specific `status` enum and lifecycle meaning.

Required metadata:

```json
{
  "x-sdlc-task-lifecycle": {
    "statusProperty": "/status",
    "resultProperty": "/result",
    "initialStatuses": ["planned"],
    "statuses": {
      "planned": {
        "kind": "transitional",
        "result": "optional",
        "resultPresence": "empty-only",
        "allowedResultPaths": [],
        "requiredResultPaths": [],
        "forbiddenResultPaths": ["/result/example"]
      },
      "complete": {
        "kind": "terminal",
        "result": "required",
        "resultPresence": "required",
        "allowedResultPaths": ["/result/example"],
        "requiredResultPaths": ["/result/example"],
        "forbiddenResultPaths": []
      }
    },
    "transitions": {
      "planned": ["active", "blocked", "deferred"],
      "complete": []
    }
  }
}
```

- `statusProperty` and `resultProperty` are JSON Pointers within the task-specific
  payload. The current task contracts use `/status` and `/result`.
- `initialStatuses` declares the statuses permitted for a new task record. The
  current task contracts use only `planned`.
- `statuses` keys must match the task schema's root `status` enum.
- `kind` describes the lifecycle category and is not an outcome or approval.
- `resultPresence` is `empty-only`, `partial`, or `required`. It controls result
  presence without changing ordinary JSON Schema validation.
- `allowedResultPaths`, `requiredResultPaths`, and `forbiddenResultPaths` are
  complete, status-specific JSON Pointer policies. Every populated result field
  must be allowed, every required path must be present, and forbidden paths must
  be absent. The current contracts derive these paths from the top-level result
  fields in each task schema.
- `transitions` maps each status to its allowed next statuses. A terminal status
  has no normal outgoing transitions. `superseded`, where supported, is terminal
  and may retain the prior result without requiring a new one; recovery requires
  a new task or work item rather than resuming the superseded record.
- Unknown `x-sdlc-*` metadata is invalid until documented here and covered by the
  schema-audit tests.

The envelope `processingStatus`, task lifecycle `status`, and result-specific
`status` are independent values. Validation must never derive one from another.
Ordinary JSON Schema keywords remain authoritative for types, enums, required
fields, formats, and additional properties; metadata adds lifecycle policy only.

## Reference schemas

A standalone string schema supported by `ref validate --ref` must declare
the `x-sdlc-reference-type` convention with value `true`, have a stable absolute `$id`, and provide at least
one root-level string example. Reference-schema discovery is recursive under the
installed schema registry and is separate from the target repository root.

## CLI response schemas

Task-type payload contracts use the `sdlc-task-*` family. Command response
contracts use the `sdlc-cli-*` family and are persisted under matching versioned
paths such as `schemas/sdlc-cli-task-next/v1/` with IDs such as
`https://schemas.handschuh.dev/sdlc/cli-task-next/v1`.

CLI response objects should be closed, include a canonical `schema` property when
they are versioned envelopes, and provide representative examples. New response
schemas must be discovered by the complete schema audit and validated with
representative success and failure instances before commit. A CLI response must
not be named as a task-type schema merely because it selects or summarizes tasks.

## Field roles and registry

The `x-field-role` convention documents whether a schema field is authoritative or derived. Schema
registries are resolved by the installed schema validator; target repositories do
not need to contain a `schemas/` directory. Keep schema IDs versioned under
`https://schemas.handschuh.dev/sdlc/` and use repository-relative schema paths when
invoking `schema-validate --root`.

## Convention audit

The schema audit enumerates every `x-sdlc-*` key in the registry. A new key must
be added to this document with its location, shape, consumer, interpretation,
and validation behavior before it is introduced. Unknown metadata is ignored by
ordinary JSON Schema but is rejected by lifecycle-aware host validation unless it
has an explicitly documented interpretation.

The `x-identifier-prefix-conventions` convention may be attached to a
reference schema to declare entity-kind prefixes, examples, and naming guidance
for repository-unique identifiers. Reference discovery treats it as descriptive
metadata; identifier validation and migration consume the declared conventions
where the selected reference type supports them.
