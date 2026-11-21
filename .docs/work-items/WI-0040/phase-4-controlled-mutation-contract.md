# WI-0040 Phase 4 controlled mutation and receipt contract

## Purpose

This document defines the Phase 4 boundary for controlled task mutations. It
consumes the lifecycle invariants from WI-0037 and the readiness gates from
WI-0039. It does not replace readiness with completion or claim that receipts
prove implementation correctness.

## Result input

`task record` uses:

```bash
sdlc task record --task <uid> --result <path-or-inline-json-or-yaml> [--status <status>] [--json]
```

`--result` accepts either an existing regular JSON/YAML file path or one inline
JSON/YAML object. JSON is valid YAML syntax. The input must parse as one object;
arrays, scalars, null, malformed content, unreadable paths, and multi-document
YAML are rejected. There is no `--result-file` option.

The task file's existing format is preserved. A result mutation changes only the
task result unless `--status` is supplied. With `--status`, result and lifecycle
status are one atomic candidate mutation. Envelope `processingStatus` remains a
separate host fact and is never inferred from result or task lifecycle status.

## Generic lifecycle component

One reusable lifecycle component must resolve and validate the selected task
schema's `x-sdlc-task-lifecycle` metadata. It must use the declared
`statusProperty`, `resultProperty`, `initialStatuses`, `statuses`, per-status
result presence and path policies, and `transitions`. Commands must not hard-code
task-type status names or transition rules.

`task lifecycle status` is read-only when `--status` is omitted. With `--status`,
it validates the declared transition, target result policy, complete envelope,
and readiness boundary before writing a receipt-backed mutation. A same-status
request is a no-op.

## Planning boundary

Task intent may be edited without a mutation receipt only while all of these are
true:

1. the task was planned before the candidate change;
2. the task remains planned after the candidate change; and
3. the task has no prior mutation receipt.

Result changes and lifecycle-status changes always require receipts. Once a task
has begun processing, intent changes also require controlled mutation handling and
cannot be smuggled into an unreceipted task-file edit. Envelope processing state
does not replace task lifecycle state for this decision.

## Receipt location and contents

Receipts are append-only JSON documents stored at:

```text
.docs/work-items/<work-item-id>/.sdlc/receipts/<receipt-file>.json
```

Each receipt must identify the work item, task UID, task path, task type,
operation, semantic changed paths, status before and after, reference commit,
complete resulting task data, exact task-file hash, task-data hash, ISO 8601 UTC
timestamp, and the resulting receipt hash.

The receipt hash algorithm identifier is:

```text
sdlc/cli-task-mutations-receipt-hash/v1
```

The fully qualified contract identifier is:

```text
https://schemas.handschuh.dev/sdlc/cli-task-mutations-receipt-hash/v1
```

The hash preimage is deterministic canonical JSON containing the receipt's task
identity, operation, status transition, changed paths, reference commit, task
data, task/file hashes, and timestamp, excluding the receipt hash and filename
from their own preimage. Object keys are sorted, array order is preserved, and
UTF-8 encoding is used.

No dependency digest, dependency-result digest, graph digest, or linearization
digest is part of this contract.

## Receipt filename

Receipt timestamps are ISO 8601 UTC values such as:

```text
2026-11-21T14:03:07.421Z
```

The filename uses the corresponding UTC timestamp and is:

```text
YYYYMMdd_hhmmss_<task-type>_<status-at-end-of-receipt>_<receipt_hash>.json
```

`hh` is a two-digit 24-hour UTC hour. The hash suffix is the lowercase
hexadecimal digest without the `sha256:` prefix. Filename timestamp, task type,
final status, and hash must match the receipt body.

## Work-item verification

The read-only work-item verifier compares a reference tree with a candidate tree
and requires receipt coverage for every result or task lifecycle-status change.
One receipt covers a combined `task record --result ... --status ...` mutation.
It detects missing, orphaned, modified, deleted, stale, path-mismatched,
status-mismatched, file-hash-mismatched, data-hash-mismatched, filename-mismatched,
and receipt-hash-mismatched receipts.

When the parent work item leaves `planned`, the verifier performs the complete
task mutation audit. Pre-processing intent-only edits remain allowed for tasks
that are still planned and have no prior mutation receipt. A task result or
lifecycle-status change is never allowed without a matching receipt.

## Pre-commit boundary

Pre-commit invokes the verifier against `HEAD` and the Git index, reading staged
task and receipt bytes from the index. It runs before ordinary work-item
validation and blocks unreceipted task result/status changes. Local hooks are
workflow enforcement and defense in depth, not tamper-proof security or hosted
merge authority.

## Non-claims

Passing mutation validation proves only that the candidate task record, lifecycle
policy, receipt, reference commit, and local staged-byte relationship satisfy the
declared contract. It does not prove implementation correctness, provider
behavior, deployment safety, evidence completeness, completion eligibility,
release eligibility, business success, or production readiness.