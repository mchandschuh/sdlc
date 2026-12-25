---
title: Let a request's dependsOn name work items in other repositories, and hold planning until they are planned
priority: urgent
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
---

## Observed need

`dependsOn` in `work-item.json` can name a work item of another registered repository (WI-0142, WI-0151, WI-0152, WI-0153). The `dependsOn` of
a request cannot: WI-0156 added it for bare identifiers only (`REQUEST_DEPENDENCY_ID` in `src/core/work-item-request.ts`). The owner, on
2026-12-25: this was an oversight in the original `dependsOn` work, and cross-repository work is increasing.

What it causes:

- Dispatch does not see a dependency that stands only in the request's text, so it starts a planner too early.
- That planner cannot finish. `work-item validate` rejects a `dependsOn` entry whose work item is request-only in its own repository, and
  `STATE wait-planning --on` refuses a global reference. The wait cannot be recorded, so the next cycle can start another planner.
- It happened in genadv on 2026-12-24 (WI-0006 there, which needs langgraph-exec WI-0014): two planner runs, one of them on the upgraded model,
  ended without a plan. Source: the unfiled draft `WI-0006-sdlc-planner-planning-wait-on-other-repository`.
- On 2026-12-25 four requests were filed that can state such dependencies only in prose: WI-0378 here, and WI-0002, WI-0004 and WI-0005 of
  `vector-module-sdlc-metrics`.

## Required behavior

**Declaring**

- The front-matter `dependsOn` of a request accepts, beside bare identifiers, the global work-item reference that `work-item.json` accepts. A bare
  identifier still always means the request's own repository.
- `work-item new --depends-on`, `work-item new --file`, and `work-item new edit --add-dependency` and `--remove-dependency` accept it.
- On the command line a registered repository can also be named by its registry name with the work-item identifier, so that nobody has to write the
  encoded reference by hand. The global reference is what is stored. An ambiguous or unknown name is refused with one line that lists the
  candidates. The planner chooses the notation.
- The named work item must exist, as a request or planned, on the primary branch of its registered checkout. Otherwise the command refuses with one
  line and commits nothing. A global reference to the own repository counts as the bare identifier, also for duplicates.
- Requests with bare identifiers stay valid and keep their bytes and meaning.

**Waiting**

- Dispatch and `work-item next` hold a request-only work item `blocked` while a declared work item of another repository has no `work-item.json` on
  that repository's primary branch, as they do for the own repository. The reason names the repository, the work item and the cause: not planned,
  missing or repository unavailable. It returns to `plan` without a user action.
- `STATE wait-planning --on` accepts the same references, with the same effect. This covers the draft named above.
- A declared work item that was withdrawn, rejected or abandoned is reported as such, so that nobody waits for it silently.
- A cycle of requests across repositories that wait for each other is reported, not waited on forever.

**Planning and display**

- The planner confirms, extends or corrects these entries as it does bare ones, and copies the kept ones to `work-item.json` unchanged.
- `work-item summary`, `list`, `next` and `dispatch` show the repository and the work item in readable form, and `--json` gives the stored
  reference. Schemas that change get a new version where the schema rules require one.
- The agent definitions, SKILL.md and command help describe the form and say that such a dependency is declared, not only written as prose.

**Repositories without a remote**

- `repositoryIdentifier` returns `local/<directory name>` for a repository without `origin`, and another value once a remote is added. So a stored
  reference stops resolving when a local repository is published, or its directory is renamed. `vector-module-sdlc-metrics` is in this state now.
- A dependency declared before such a change must still resolve afterwards, or be reported with the exact fix. It must never resolve to another
  repository. The registry and the binding already hold a stable repository id; the planner decides whether to use it, and keeps existing
  references valid.

Tests use temporary repositories and cover at least: declaring, editing and removing; each refusal; waiting and release; an unavailable repository;
the same identifier in two repositories; a cycle; a repository without a remote that then gets one; and unchanged behavior for bare identifiers.

## Scope limits

- Only checkouts registered on this machine are read. Nothing is fetched, and no other repository is written.
- What `work-item.json` accepts in `dependsOn`, and that a dependency must be complete before implementation, stay as they are.
- Request drafts lose `dependsOn` when they are filed; that is the subject of the unfiled draft `WI-0154-steward-drafts-carry-dependson`. When it is
  built, it uses the form defined here.
- Existing requests are not rewritten. Their authors add the declarations with `work-item new edit`.
