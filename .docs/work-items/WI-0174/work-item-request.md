---
title: "Work-item overrides: force work-item.json values from request front matter"
priority: medium
---

Today the person filing a request can fix only `title` and `priority` in its front matter. Everything else in
work-item.json is decided by the planner, so a fact already known at intake (a merge target, dependencies, a
version impact) can only be written as prose and hoped for. Example: a consumer repository plans a milestone and
wants every work item of the milestone created with the same `context.mergeTarget.branch`; there is no way to
force that.

Add work-item overrides: values given at intake that the generated work-item.json must contain.

- **Intake.** `sdlc work-item new` accepts a repeatable `--override <json-pointer>=<value>` (the pointer syntax
  of `work-item data --path`). The value is parsed as JSON; the planner decides how a plain string is written so
  that types are never ambiguous (for example `"master"` vs `1`), and documents it in `--help`.
- **Storage.** The overrides are written to the request's front matter under one member, e.g.
  `workItemOverrides:`, as a nested YAML mapping that mirrors work-item.json. The front-matter rule
  (src/core/work-item-request.ts) and its schema accept the new member; the closed v1 schema gets a new version.
  `work-item new edit` keeps the member byte for byte (it does not edit overrides in this item).
- **Application.** The planner writes every override into work-item.json: objects merge, arrays and scalars
  replace. `.claude/agents/sdlc-planner.md` states this and that an override wins over the planner's own
  judgment; the planner may record a disagreement in its commit's Decisions section but not deviate.
- **Enforcement in code, not only in instructions.** `sdlc work-item validate` reports a finding when a work
  item's work-item.json does not contain a value its request's `workItemOverrides` sets, so a planner that ignores
  an override fails validation (and the strategy review) instead of passing silently.
- **Guard rails.** Overrides of identity and lifecycle fields are refused at intake with one line naming the
  pointer: at least the work-item ID, `status`, `request` (text and digest), `context.branch.created`, and the
  members the front matter already carries (`title`, `priority`). An override whose value would make the record
  invalid against the work-item schema is refused at intake when that can be checked, and otherwise surfaces as a
  validation finding at planning.

Relationship to other work items: WI-0163 (`--depends-on` in the request front matter) is not a case of this
mechanism and stays separate. Its dependencies are a floor: the planner keeps every one of them and adds the
dependencies it resolves itself. An override replaces the value it names, so an override of `/dependsOn` would
discard the planner's dependencies; this item does not change how `dependsOn` is planned. If both items land,
`--depends-on` and an override of `/dependsOn` on the same request are refused at intake, with one line naming
both. This item does not change dispatch.

Out of scope: allowing a merge target other than `main` or `master`. An override can carry
`/context/mergeTarget/branch`, but branch validation, the work-item schema, the pre-push and post-merge hooks,
dispatch, and the integrator still accept only the primary branch; milestone (pre-release) merge targets are a
separate work item.

Motivation: the llm repository's vision series (llm WI-0030..WI-0053) and json-schema-authoring WI-0001 plan
milestone work whose schema versions are iterated on a pre-release branch and released by merging into the
primary branch.

Depends on: none.
