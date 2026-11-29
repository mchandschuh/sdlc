# BUG: work-item validation ignores TMPDIR and always writes to /tmp

## Observed need

Found while implementing WI-0077. `validateWorkItem` in src/core/work-item-validation.ts creates its
temporary directory with `mkdtemp(join('/tmp', 'sdlc-work-item-validation-'))`, a hardcoded path, while
the schema-document helper in the same file uses `tmpdir()`. The pre-commit hook runs this validation and
copies the schema registry (about 146 entries) into that directory once per task. When /tmp ran out of
inodes (1,048,576 used, mostly directories leaked by test runs; see WI-0080), every commit that touched a
work item failed with ENOSPC, and setting TMPDIR to a directory on another file system did not help,
because the validator ignores it.

## Required behavior

Work-item validation, in the CLI and in the pre-commit hook, creates its temporary files under
`os.tmpdir()`, so TMPDIR is honored, and removes them afterwards as it does today. A test shows that a
validation run with TMPDIR set creates its temporary directory under that directory.

## Scope limits

Only the temporary-directory choice in work-item validation and its test. Do not change validation
results, the hook's behavior otherwise, or the test-fixture cleanup that WI-0080 covers.
