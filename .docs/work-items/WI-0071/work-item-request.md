# BUG: schema-validate gate fails on master and in worktrees

## Observed need

The repository gate `schema-validate --root schemas $(find schemas -type f -name '*.schema.json' -print | sort)`
(printed by the orchestrator's `gates` command and listed in SKILL.md section 8) exits 1 on master.
It was observed during the round-2 review of WI-0042 (review task WI-0042-30000000, finding
WI-0042-30000000_FIND-008).

Evidence, from a `git archive` export of master at cf5194d with HOME pointed at an empty directory
(so that no home schema registry is loaded):

- 19 schemas fail, 48 pass. The failure codes are FIELD_MISSING_EXAMPLE (91), FIELD_MISSING_DESCRIPTION (73),
  EXAMPLE_INVALID (24), SCHEMA_COMPILE_ERROR (2), MISSING_DESCRIPTION (1), MISSING_EXAMPLES (1), and
  ROOT_EXAMPLE_INVALID (1).
- Failing schemas include common/v1/sdlc-acceptance-criterion, sdlc-cli-dependency-linearization/v1,
  sdlc-cli-task-next/v1, sdlc-cli-work-item-next/v1, sdlc-collection-list/v1, sdlc-config/v1,
  sdlc-ref/v1/sdlc-ref-work-item-migration, sdlc-task-decision/v1, sdlc-task-decomposition/v1,
  sdlc-task-delivery/v1, sdlc-task-design/v1, sdlc-task-implementation/v1, sdlc-task-research/v1,
  sdlc-task-review/v1, sdlc-task-rework/v1, sdlc-task-test-strategy/v1 and v2, sdlc-task-validation/v1,
  and sdlc-work-item-validation/v1.
- The WI-0042 branch fails the same 19 schemas and no other, so the failure predates WI-0042.

A second, environmental failure adds to it: the home registry `~/.schema-validate/config.json` lists the
primary checkout's `schemas` directory. When the gate runs in a linked worktree or any other copy of the
repository, each schema `$id` is found twice and `schema-validate` reports SCHEMA_COMPILE_ERROR
"Duplicate local schema identifier" for further schemas (common/v1/sdlc-evidence and
common/v1/sdlc-task-result-reference in addition to the 19 above).

Because the gate fails everywhere, reviewers and integrators cannot use it to detect a schema regression;
a new failure would be hidden among the existing ones.

## Request

Make the schema gate pass on master and in linked worktrees:

1. Bring the 19 failing schemas into conformance with the `schema-validate` authoring rules (descriptions
   and examples for every named field and reusable definition, examples that validate, and schemas that
   compile), without changing any schema's validation behavior.
2. Make the gate independent of the operator's home schema registry, for example by documenting and using
   an invocation that ignores the home configuration, or a repository-local configuration, so that running
   it in a worktree does not load the primary checkout's schemas as duplicates.
