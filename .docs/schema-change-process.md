# A dedicated process for schema changes

## Purpose

Schema changes in this repository can run into Git hook validation: a work item
that changes a record schema may be unable to commit its own records, although
they conform to the schema it changes. This document, written for WI-0189,
describes how the hooks validate records today, the issues a schema-changing
work item runs into with their evidence, and potential solutions for a dedicated
work item process for schema changes that stays within process (no hook bypass)
while keeping the deterministic safeguards. It ends with a recommended process
and the follow-up changes needed to adopt it.

This is a research document. It adopts nothing: no schema, hook, command, agent
definition, or script changes with it, and every process in the solutions
section is a proposal. Statements about today's behavior describe the source at
master f701e82 (2026-11-29), the base of the WI-0189 branch; later changes on
master may make them stale.

## How records are validated today

### The hook wiring

- Every worktree of this repository shares one hooks directory. A linked
  worktree has no hooks directory of its own: `git rev-parse --git-path hooks`
  in the WI-0189 worktree names `.git/hooks` of the main checkout, and
  `scripts/install.mjs` installs into the directory that command names
  (`hooksDirectory`).
- The installed wrappers call the dispatcher by absolute path. `managedBlock` in
  `scripts/install.mjs` writes `node "<DISPATCHER>" dispatch "<hook>" "$@"`,
  where `DISPATCHER` is the `git_hooks.mjs` beside the installer that ran. In
  this repository that is the main checkout's `scripts/git_hooks.mjs`, so a
  commit in any linked worktree runs the main checkout's dispatcher.
- Only three hooks start the dispatcher (`DISPATCHING_GIT_HOOKS`: `pre-commit`,
  `post-merge`, `pre-push`). Of these, only `pre-commit` validates work-item and
  task records:
  - `post-merge` prints a reminder (`postMerge`).
  - `pre-push` parses `work-item.json` with `JSON.parse` to find newly
    completed work items and their impact (`changedCompletedWorkItems`); it
    validates no record against a schema.
- `pre-merge-commit` does not start the dispatcher (its wrapper is the no-op
  block, and `preMergeCommit` returns 0), so a clean merge validates nothing; a
  conflicted merge is concluded by `git commit` and runs `pre-commit`.

### What pre-commit checks, with which CLI and schemas

`preCommit` in `scripts/git_hooks.mjs`:

1. Selects the work items to check from the staged paths: every
   `.docs/work-items/<ID>/` path in `git diff --cached` (`stagedWorkItems`),
   less request-only work items (`classifyRequestOnlyWorkItems`).
2. Enforces the branch rules: on an `<ID>-planning` branch every staged path
   must be under `.docs/work-items/<ID>/` (`planningBranchViolations`); a
   staged change to an existing task record must be committed on the work
   item's `context.branch.name`, read from `work-item.json` in the working tree.
3. Runs `work-item validate --work-item <ID> --json` for each selected work item
   with `cliPath = resolve(import.meta.dirname, '..', 'bin/cli.js')`: the CLI
   beside the dispatcher, which is the main checkout's `bin/cli.js`. The working
   directory is the root of the committing worktree, so repository data comes
   from that worktree. WI-0053 put the CLI beside the dispatcher so that
   consumer repositories, which hold no sdlc scripts, run the installed sdlc.
4. Runs `hook precommit testCase` with the same CLI when a task record or a
   marker line is staged (`testCaseTraceCheckNeeded`).

What that validation reads:

| Input | Where it comes from | Source |
| --- | --- | --- |
| Validator code | The main checkout's `dist/` as it was last built. `bin/cli.js` imports `../dist/cli/main.js`. It follows master only because the integrator rebuilds the main checkout after a merge (`.claude/agents/sdlc-integrator.md`, "rebuild the main checkout, because the shared Git hooks run its built CLI"). | `bin/cli.js`, `scripts/git_hooks.mjs` |
| Schemas | Files read at run time from `<schemaRegistryRoot>/schemas`. `schemaRegistryRoot` is the CLI's own package root (`packageRoot`, the main checkout) unless the sdlc configuration sets it; the configuration layers are `<package root>/.config`, `~/.sdlc`, and the directory named by `SDLC_CONFIG`, merged in that order. The hook spawns the CLI without an `env` option, so the caller's `SDLC_CONFIG` reaches it. | `commandContext` and `resolveSdlcConfig` in `src/core/configuration.ts`; `resolveConfigRoots` in `nodejs-common` |
| Task lifecycle rules | The `x-sdlc-task-lifecycle` metadata of the same schema files (`requiredResultPaths` and the other per-status rules). | `validateTaskLifecycleTransition` in `src/core/work-item-validation.ts` |
| Records | The committing worktree's files on disk, not the index: `validateWorkItem` reads `work-item.json` with `readFile`, and task discovery reads the steps directory with `readdir` and `readFile`. The whole work item is checked, every task and its references, not only the staged files. Declared dependencies of this repository are resolved from the same worktree (`resolveReference` reads the record file); since WI-0151, a dependency on another repository's work item is read from the committed primary branch of that repository's registered checkout. | `validateWorkItem` in `src/core/work-item-validation.ts`; `src/core/discovery.ts`; `validateWorkItemDependencies` in `src/core/work-item-dependencies.ts` |

The test-case trace check is different: it reads the staged blobs from the index
(`git ls-files --stage` and `git cat-file` in
`src/core/test-case-correlation.ts` and `src/core/staged-test-case-markers.ts`)
and loads no schema; it interprets record fields such as `result.testCases`,
`procedure.executionMode`, and `task.status` with the main checkout's code.

The same holds for a commit on a context branch and on a planning branch in a
linked worktree: the branch changes which branch rules apply, not which
dispatcher, CLI build, or schemas run. In short, a commit in a worktree is
validated with the main checkout's build and the main checkout's `schemas/`
files, not with the schemas of the tree being committed.

The agent gates have the same property. `sdlc` on the agents' PATH is the main
checkout's `bin/cli.js`, and the implementer, reviewer, and integrator
definitions run `sdlc work-item validate --work-item <ID> --json` in the context
worktree (WI-0197 request, which reproduced it on WI-0109). The gates that run
`node ./bin/cli.js` from the worktree, as the task records' validation
procedures do, use the worktree's own build and schemas.

## Issues for a work item that changes a schema

Each issue is marked as observed (it happened, with the record that shows it) or
derived (it follows from the source named above and has not been observed).

### I1. A loosened schema: the work item's own records are refused (observed)

A work item that removes a required property, or a lifecycle
`requiredResultPaths` entry, and whose records omit it, is refused by
`pre-commit`, because the main checkout's schemas still require it.

Evidence: WI-0109 removed `reproducibility` from the required properties of the
review result in `schemas/sdlc-task-review/v1/sdlc-task-review.schema.json` and
from the `requiredResultPaths` of its lifecycle statuses. Its review record
followed the changed schema and was refused three times (process review
`.docs/process-reviews/2026-11-29.md`, issue 1, and the WI-0187 request):

- 18:18:32 UTC, the dispatcher's reviewer: `git commit` exit 1 with
  `/result [required] must have required property 'reproducibility'` and
  `Lifecycle status complete requires /result/reproducibility in
  sdlc-task-review/v1/sdlc-task-review.schema.json`. The two findings come from
  the two mechanisms above reading the same schema file: the JSON Schema
  `required` list and the lifecycle `requiredResultPaths`. With the branch's own
  build, `work-item validate`, `task validate`, and `work-item trace` exited 0
  for the same records.
- 18:44:25 and 18:57:46 UTC, two re-reviews in a session the user started in the
  worktree: the same two findings each time.

The reviewers did not use `--no-verify` and did not write placeholder digests,
which WI-0109 forbids. The work item went to the user; the user's two attempts
to commit with `--no-verify` were denied by the session's permission settings,
and the WI-0187 request records the first two review records as committed past
the hook; how is not recorded. The cost was four questions to the user, one
reviewer run lost to a collision, a refused planning merge, and a work item
worked by hand. WI-0109 merged as 3bf666b.

The next occurrence is predicted, not observed: WI-0180 (`urgent`, started on
master as ab66751)
removes `startedAt` and `finishedAt` from the required properties of the review
execution receipt (`$defs/ExecutionReceipt`, which requires both at f701e82) and
tells the reviewer to omit them, so its review record would meet the same
refusal while the hook validates with the main checkout's schemas.

### I2. The agent gates refuse the same records (observed)

The gates that run `sdlc work-item validate` in the worktree validate with the
main checkout's schemas too, so a record that `pre-commit` would accept after a
hook-only fix still fails the reviewer's and the integrator's gate. Evidence:
the WI-0197 request reproduced it on WI-0109 (2c022a3, review record staged):
the main checkout's CLI exits 1 with the two findings of I1, the worktree's
`node ./bin/cli.js` exits 0.

### I3. A new schema file or version is unknown to the hook (derived)

`validateWorkItem` derives the schema file from the record's `schema` URI
(`work-item/v<N>/work-item.schema.json`), and `validateTask` derives the task
schema from `task.taskSchema`; both read the file under the main checkout's
`schemas/`. A work item that adds a schema version and writes its own records
against it is refused, because the file does not exist there. The same applies
to a new `$defs` entry or property that a record uses under a closed object
(`additionalProperties: false`).

### I4. A tightened schema: the hook accepts what the branch's schema rejects (derived)

A work item that adds a required property or a narrower rule is validated by
`pre-commit` against the main checkout's looser schema, so records that violate
the branch's own schema are accepted at commit time. The `sdlc work-item
validate` gate of the agent definitions accepts them too, because it uses the
main checkout's schemas (I2), and the test suite does not read the repository's
own records. Only a run of the worktree's own CLI (`node ./bin/cli.js work-item
validate`, as the task records' validation procedures name it) finds them, so the
deterministic check moves from the commit to that run.

### I5. A merged schema change applies at once to every branch (derived)

The schemas are files read at run time from the main checkout's working tree,
so a schema change takes effect for every worktree's commits as soon as the
merge updates the main checkout, while validator code changes take effect only
when the main checkout is rebuilt. Two consequences:

- After a tightening merges, a branch cut earlier is validated with schemas its
  own tree does not have: a commit to one of its work items is refused if its
  records follow the older schema, until the branch is rebased and its records
  migrated. Existing records on master that the tightened schema rejects are
  refused the next time a commit stages any path of their work item, because the
  whole work item is validated.
- Between a merge and the rebuild, the main checkout runs the previous build
  with the new schema files. A change that needs both, for example a new form of
  `x-sdlc-task-lifecycle` metadata that only the new code reads, is checked by
  code that does not understand it.

### I6. No in-process path for the records (observed)

When I1 happens, an agent has no way to commit within process: the agent guard
refuses `--no-verify`, `commit -n`, and redirecting `core.hooksPath`
(`checkUniversal` in `.claude/hooks/sdlc-agent-guard.mjs`), and the work item
forbids the placeholder values that would satisfy the old schema. The work item
stops for the user, as WI-0109 did. One lever changes what the hook validates
with and is not refused by the guard: a caller's `SDLC_CONFIG` naming a
configuration whose `schemaRegistryRoot` is a directory that holds another
`schemas/`. The WI-0187 plan
reproduced that the main checkout's CLI exits 0 on WI-0109 when its existing
`schemaRegistryRoot` configuration selects a directory holding a copy of
WI-0109's index `schemas/`.

### Related constraints (not schema issues by themselves)

- The records validated are the worktree's files, not the staged blobs. A
  solution that takes the schemas from the index validates staged schemas
  against working-tree records; the two agree only when the worktree has no
  unstaged changes to them.
- The test-case trace check interprets test-strategy and implementation records
  with the main checkout's code (see above). A schema change to the fields it
  reads would be read with master's understanding of them. Not observed.
- Consumer repositories hold no sdlc scripts and validate with the installed
  sdlc CLI and its schemas (WI-0053). Every solution below must keep that.

## Potential solutions

### S1. Split the change: widen first, switch writers second (process only)

What it is: a schema change whose records would not pass the main checkout's
schemas is split into two work items, in the order that keeps every record valid
under both the old and the new schema:

- Loosening (I1): work item A makes the schema accept both forms (drops the
  `required` entry and the `requiredResultPaths` entry) and keeps writing the old
  form in its own records. After A merges and the main checkout is rebuilt, work
  item B changes the agent definitions so new records omit the field.
- Tightening (I4): work item A migrates every existing record to the new form
  and switches the writers (the agent definitions) to it while the schema still
  accepts both. Work item B then tightens the schema.
- New version (I3): work item A adds the schema file and its tests, with no
  record using it. Work item B moves records to it.

How records are committed: every record that A and B commit conforms to the
schemas in the main checkout at that time, so `pre-commit` accepts it unchanged.

Safeguards kept: all of them; the hook, the agent guard, and the gates do not
change. Safeguards weakened: none.

Issues resolved: I1, I2, I3, and I6 for every change that can be split; I4,
because the tightening lands only after the records conform; and the first part
of I5, because a branch cut before B merges has no record in the old form to
migrate. The second part of I5 remains.

Pros: needs no tool change and can be used today; the old and new schemas both
accept every committed record, so other branches are not disturbed.

Cons:

- Two work items, two reviews, and a wait for the merge and rebuild in between.
- It does not fit every change. WI-0109 could not keep writing the old form,
  because the only values available for `reproducibility` were the all-zero
  placeholder digests it was filed to stop; A's review record would have written
  them one last time.
- Whether a change can be split, and in which order, is a planning judgement;
  nothing checks it deterministically.

### S2. Validate with the schemas of the tree being committed (tool change; WI-0187 and WI-0197)

What it is: in this repository, `pre-commit` copies `schemas/` from the index into
a temporary registry and selects it as `schemaRegistryRoot` for its
`work-item validate` runs; the code stays the main checkout's build. This is the
plan of WI-0187, whose planning merged into master (9faad19; status `planned`,
not implemented at f701e82). It detects the sdlc repository by an index `package.json`
with the dispatcher package's name, prints one line when the index schemas
differ from the main checkout's, and leaves consumer repositories unchanged.
WI-0197 (request only at f701e82) asks the same for the agent gates.

How records are committed: the schema-changing work item commits its records
with a normal `git commit`; they are checked against the schemas in the same
tree.

Safeguards kept: every record is still validated, with the same findings, and
the refusal text is unchanged; consumer repositories keep the installed schemas;
the guard is unchanged.

Safeguards weakened: the hook no longer proves that a record conforms to the
primary branch's schemas, only that a tree's records and schemas agree. A branch
can loosen a schema and commit a record that violates the old one in the same
commit. What compensates is the review of the schema change before merge and the
branch's own tests that pin schema rules (for example
`tests/task-review-schema.test.ts` from WI-0109); the one-line notice makes the
case visible, but none of these refuses it deterministically.

Issues resolved: I1 and I3 at commit time; I2 once WI-0197 lands; I4, because
the hook now checks the branch's tighter schema; the first part of I5, because a
branch is validated with its own schemas until it is rebased; I6, because the
records need no other lever. Not resolved: the second part of I5 (build and
schemas from different commits) and the mismatch of master's code with the
branch's schemas, for example lifecycle metadata the master build cannot read.
The records are still the working-tree files (the WI-0187 plan keeps this).

Pros: one work item per schema change; no process for agents to remember; the
same rule for every kind of change.

Cons: weakens the "records conform to the primary branch's schemas" property at
commit time into a review-based control; adds a copy of `schemas/` per commit
that stages a work item; adds a repository-detection rule to the hook.

### S3. Validate with the branch's own build (tool change)

What it is: in this repository, `pre-commit` and the gates run the committing
worktree's `bin/cli.js`, so code and schemas both come from the branch.

How records are committed: a normal `git commit`, checked by the branch's own
validator.

Safeguards kept: every record is validated. Safeguards weakened: the branch
controls the validator code as well as the schemas, so a branch can weaken or
remove a check and pass its own records with it; the WI-0187 plan rules this out
as a non-goal ("Validating with a branch's own CLI code is not in scope").

Issues resolved: I1 to I4, the first part of I5, and the code and schema mismatch
of S2. Not resolved: the hook depends on the worktree's build, which a fresh
worktree does not have (the WI-0189 worktree had no `node_modules` or `dist`
until `yarn install` and `yarn build`), and a stale build validates with stale
code.

Pros: the validator and the schemas always match the tree's code.

Cons: the weakest safeguard of the three tool options; slow and fragile
(missing or stale builds); differs from what the integrator's merge and the
consumer repositories run.

### S4. Redirect the schemas per commit with SDLC_CONFIG (no tool change)

What it is: the committer sets `SDLC_CONFIG` to a directory holding a
`config.json` whose `schemaRegistryRoot` is a directory holding a copy of the
branch's `schemas/`.
The hook's CLI inherits it (see the table above), and the WI-0187 plan
reproduced that the main checkout's CLI exits 0 on WI-0109 when its
`schemaRegistryRoot` configuration selects such a directory.

How records are committed: a normal `git commit` with the environment variable
set; the hook runs and validates, but against schemas the caller chose.

Safeguards kept: the hook runs and every record is validated against some
schema. Safeguards weakened: the caller chooses the schemas, so any schema
directory, including one edited for the purpose, passes the records; nothing
records that it happened; the agent guard does not see it. In effect it is a
bypass of the schema check that the guard does not catch.

Issues resolved: I1, I3, and I6 for the committer who uses it; not I2 unless the
gates are run the same way, not I4 or I5.

Pros: works today without a code change.

Cons: invisible, unreviewable, and available to every caller; it should not be
part of any process, and it is listed here because it exists. Whether the hook
should pass the caller's `SDLC_CONFIG` and `SDLC_SCHEMA_VALIDATE` to its CLI is a
follow-up question (F6).

### Baseline: the user commits past the hook

The status quo for WI-0109: the work item stops for the user, who commits by
hand. It resolves I1 for that commit only, bypasses every pre-commit check for
it, costs the user's time, and leaves no record of what was checked. It is not a
solution; it is what each of the above replaces.

### Comparison

| | S1 split | S2 tree schemas | S3 branch build | S4 SDLC_CONFIG |
| --- | --- | --- | --- | --- |
| Tool change | none | hook (WI-0187), gates (WI-0197) | hook and gates | none |
| Records committed by | normal commit, old-and-new compatible | normal commit | normal commit | commit with a caller-set variable |
| Safeguard weakened | none | primary-schema conformance at commit time, compensated by review | validator code controlled by the branch | schema choice left to the caller, unrecorded |
| Resolves | I1, I2, I3, I6 when splittable; I4; I5 first part | I1, I3, I4, I6; I2 with WI-0197; I5 first part | I1 to I4, I6; I5 first part | I1, I3, I6 for one committer |
| Fails for | changes that cannot be split (WI-0109) | changes needing master code to read new metadata | fresh or stale worktree builds | every review and audit need |

## Recommended process

Recommendation: a dedicated schema-change process that uses S2 as the mechanism,
S1 for the changes S2 does not cover, and deterministic checks that make the S2
loophole visible. S2 resolves the observed issues with one work item per change
and keeps validation on the main checkout's code; S3 gives up more than it
gains, and S4 must not be a process. S1 alone cannot handle a change like
WI-0109, but it remains the right order for tightenings and for changes that
need new validator code.

Steps for a work item that changes a file under `schemas/` (proposed):

1. Planning names the schema change: the work item's scope lists every schema
   file it changes and says whether the change loosens, tightens, or adds a
   version. The strategy has a test case per schema rule that changes, in the
   schema's own test file, so the branch's suite pins the new rule.
2. A tightening, or a change whose validation needs new validator code (for
   example new lifecycle metadata), is split as in S1: records or code first,
   schema second. A loosening or a new version is one work item.
3. The implementation commit carries the schema change and its tests before any
   record that depends on it, so the schema the records are validated against is
   committed and reviewable on its own.
4. Records are committed with a normal `git commit`. Once WI-0187 has landed, the
   hook validates them with the schemas of the tree being committed and prints
   its notice line; once WI-0197 has landed, the gates do the same.
5. The reviewer reviews the schema diff as part of the change and checks the
   notice and the compatibility report (F3) for records that pass only because
   of the branch's schema.
6. After the merge, the integrator rebuilds the main checkout (already its rule
   in this repository), and branches cut before the merge are rebased before
   they rely on the new schema.

Interim, until WI-0187 and WI-0197 are on master: use S1 where the change can be
split; otherwise plan the work item knowing that its records will stop for the
user, as WI-0109 did, and say so in the plan. No agent uses `--no-verify`, a
redirected hooks path, or `SDLC_CONFIG` to get a record past the hook.

Reasons:

- It resolves the observed issues (I1, I2, I6) and I3 with a normal commit and
  no bypass, which is what the request asks for.
- It keeps the validator code on the main checkout's build, so a branch cannot
  weaken the code that checks it, and consumer repositories keep the installed
  CLI and schemas.
- The loophole of S2 is the one weakened safeguard. Steps 1, 3, and 5 and F3
  turn it from an unseen risk into a reviewed diff plus a deterministic report,
  and S1 keeps tightenings, which S2 handles least well across branches (I5),
  on the path that never weakens anything.

## Follow-up changes to adopt it

These are named here only; WI-0189 files, plans, and changes none of them. New
checks follow the repository's rollout order: a CLI command first, used by the
agents in their gates, then a hook in a later work item.

- F1. WI-0187 (planned, not implemented at f701e82): `pre-commit` validates
  staged work items with the schemas of the tree being committed, with its
  notice line, in this repository only.
- F2. WI-0197 (request only at f701e82): the agent gates validate a context
  worktree's records with that worktree's schemas, and the agent definitions
  name the command.
- F3. A compatibility check, CLI first: for a branch that changes `schemas/`,
  validate its staged or committed records against both the branch's schemas and
  the primary branch's schemas and report the records that pass only under the
  branch's (the loosening case), and validate every record on the primary branch
  against the branch's schemas and report those it rejects (the tightening case,
  I5). A report, not a refusal, until the rollout moves it into a gate or hook.
- F4. The planner, strategy reviewer, and reviewer definitions, and SKILL.md
  section 7 (WI-0187 already plans its part of section 7), state the steps of the
  recommended process: naming the schema change, when to split, commit order,
  and what the reviewer checks.
- F5. Optional: validate the staged blobs instead of the working-tree files, so
  the records and the schemas come from the same tree (WI-0187 keeps the working
  tree as a non-goal).
- F6. Decide whether the hook's CLI should inherit the caller's `SDLC_CONFIG`
  and `SDLC_SCHEMA_VALIDATE` in this repository (S4), or whether the agent guard
  should refuse setting them on a commit.

## Limitations

- The issues marked derived follow from the source and have not been observed;
  I1, I2, and I6 are observed, from the cited records.
- The document describes the source at f701e82 and the WI-0187 plan as merged
  at 9faad19; the plan may change before it lands.
- It judges the solutions on the safeguards and issues above; it does not
  measure their cost in time or tokens.
