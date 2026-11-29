# Marking a work item as do not work

Sometimes a request filed with `sdlc work-item new` is no longer needed, or no
longer makes sense, by the time someone gets to it. This document designs a
way to change such a work item from `written` to a do-not-work status, show
that status in `sdlc work-item list`, and keep the item from being selected
for work. The status has the same value whether the item's directory holds
only `work-item-request.md` or also `work-item.json`.

Written for WI-0100. It is a design: nothing here is adopted by a schema,
command, hook, agent definition or script. The follow-up work item that
implements it is named at the end. [recommended-statuses.md](recommended-statuses.md)
(WI-0081) recommends a terminal `withdrawn` status and leaves the request-side
mechanism to this document.

## Today's behavior

The statements below describe the code and schemas at the WI-0100 start commit
(`0417477`).

1. **`work-item list` assigns `written`; it reads no status from a request.**
   `discoverWorkItems` (`src/core/discovery.ts`) reads `status` from
   `work-item.json` when that file exists. Otherwise, when
   `work-item-request.md` exists, it reads only the title from the request and
   sets `status` to the constant `written`.
2. **The request front matter is closed.** `parseRequestDocument`
   (`src/core/work-item-request.ts`) accepts a front-matter block with exactly
   the keys `title` and `priority`, and
   `schemas/work-item-request/v1/work-item-request.schema.json` has
   `additionalProperties: false` with both keys required. A request with any
   other key is invalid: `work-item list` reports it as
   `Invalid work-item request document: <path>` and `work-item summary` fails.
   A legacy request whose first line is a `# Title` heading has no front matter
   at all. At the start commit, master holds 25 request-only work items: 13
   with front matter and 12 legacy.
3. **work-item/v3 has no do-not-work value.** Its `status` enum is `planned`,
   `accepted`, `active`, `blocked`, `implemented`, `implemented-unproven`,
   `complete` and `deferred`. WI-0072 added the optional `priority` property to
   work-item/v3 in place, without a new schema version.
4. **`--status` is a closed list; the list JSON is not.**
   `WORK_ITEM_LIST_STATUSES` (`src/core/work-item-list-filter.ts`) holds the
   eight v3 values plus `written`, and `--status` rejects anything else. In
   `schemas/sdlc-cli-work-item-list/v1`, an item's `status` is any non-empty
   string.
5. **What selects a work item for work:**
   - `work-item next` (`src/core/work-item-next.ts`) passes over only
     `complete` items, so it can select a `written` or `deferred` item. An item
     is blocked while any `dependsOn` entry is not `complete`.
   - Both dispatch classifiers, `.claude/scripts/sdlc-dispatch-preview.mjs` and
     `sdlc work-item dispatch` (`src/core/work-item-dispatch.ts`), read the
     primary branch. For a directory with only `work-item-request.md`,
     `work-item dispatch` gives stage `plan`; the preview script gives `plan`
     while the planning branch `<ID>-planning` has no commits beyond the
     primary branch, and otherwise a planning stage such as
     `strategy-review`. A `work-item.json` whose status is not `planned`,
     `active` or `complete` gets stage `other`, which starts no agent. A
     `dependsOn` entry that is not `complete` blocks the dependant.
   - `sdlc work-item start` (`src/core/work-item-start.ts`) starts only a
     `planned` item. It refuses a request-only item and every other status,
     except that re-running it on an `active` item whose branch and worktree
     exist changes nothing.
   - `sdlc-planner` plans only a `written` item, one whose directory on the
     primary branch holds only `work-item-request.md`.
6. **Other readers of the request.** The pre-commit hook checks a staged
   request-only item for a `# Title` heading, or for a closed front-matter block
   with a `title:` line. It ignores other keys (`requestDocumentHasTitle`,
   `scripts/git_hooks.mjs`). `work-item new edit` edits only request-only items.
   It refuses a request that `parseRequestDocument` rejects and keeps
   `priority` when it replaces the title.
7. **Identifiers.** `work-item new` allocates the highest `WI-####` directory
   number on master plus one (`nextWorkItemId`, `src/core/work-item-new.ts`).

## What the mechanism must do

- Hold one stored value, the same in a request-only directory and in a
  directory with `work-item.json`.
- Have it shown by `work-item list`, and accepted by `work-item list --status`.
- Give the user one step that sets it.
- Keep the item from being selected for work: by `work-item next`, by
  dispatch, by the planner, and by `work-item start`.
- Stay simple. It solves this one need and does not adopt the whole status
  set of recommended-statuses.md.

## Options

### Option 1: a `withdrawn` status in the request front matter and in `work-item.json`

A request-only item would store `status: withdrawn` as an optional third key of
its front matter. An item with `work-item.json` would store
`"status": "withdrawn"`, a new value of the work-item status enum. One command
would write the value into whichever file is the item's record.

**Pros**

- The status stays where each kind of directory already keeps its record: the
  request's front matter, which already holds `title` and `priority`, and the
  `status` field of `work-item.json`. Nothing new appears in the directory.
- The same word appears in both files and in `work-item list`, so the two
  kinds of directory cannot disagree.
- `withdrawn` is the terminal status that WI-0081 recommends ("the user decided
  the item will not be done"), so this is a step toward that set, not a
  separate vocabulary.
- The directory and its identifier stay, so the history is kept and the
  identifier is never reused.
- The pre-commit hook's request check needs no change, because it checks only
  for a title.

**Cons**

- Two schemas gain a value: work-item-request/v1 gains an optional `status`
  key, and the work-item status enum gains `withdrawn`.
- `parseRequestDocument`, `work-item new edit`, `work-item next`, both
  dispatch classifiers, `WORK_ITEM_LIST_STATUSES` and the planner's
  precondition each need a small change.
- A legacy `# Title` request has no front matter, so withdrawing it means
  converting it to the front-matter format.

### Option 2: reuse `deferred` in both places

The same as option 1, but the stored value would be the existing `deferred`.

**Pros**

- `work-item.json` needs no schema change: `deferred` is already in the
  work-item/v3 enum, and dispatch already gives it stage `other`.
- `--status deferred` already exists.

**Cons**

- `deferred` means postponed and able to return. "Do not work" means the item
  will not be done. One word for both breaks WI-0081's principle "one status,
  one meaning", and its recommended set keeps `deferred` and `withdrawn`
  apart.
- A deferred item looks like a candidate to resume, so whoever reads the list
  cannot tell dropped work from parked work.
- The request front matter still needs a new key, and `work-item next` still
  selects `deferred` items today, so the code changes of option 1 remain
  except the enum.

### Option 3: a marker file in the work-item directory

A file such as `.docs/work-items/<ID>/do-not-work` would mark the item. Its
presence would mean do not work, whatever the request or `work-item.json`
says.

**Pros**

- No change to the request format or any schema field. Legacy and front-matter
  requests are handled the same way.
- Easy to set and to undo by hand.

**Cons**

- The status would be held in two places for an item with `work-item.json`:
  the `status` field and the marker. `planned` plus a marker is a
  contradiction that every reader would have to resolve. That is the
  inconsistency the request asks to avoid.
- The pre-commit hook treats an item as request-only only when the index
  lists exactly its `work-item-request.md`. With a marker, the hook would
  validate the item and fail it for having no `work-item.json`, so the hook
  would have to change too.
- The marker is an unversioned file with no schema, and `work-item list`
  would need a second file read to show the status.

### Option 4: delete the work-item directory

The user would remove `.docs/work-items/<ID>/` from master.

**Pros**

- No new value, schema or code: an item that does not exist is never selected.

**Cons**

- `work-item list` would no longer show the item, but the request asks for the
  status to be shown there.
- The request and the decision would survive only in Git history.
- Identifiers could be reused: `work-item new` takes the highest directory
  number plus one, so deleting the newest request would give its identifier to
  the next request.
- Any `dependsOn` entry naming the item would become an unresolved reference
  that fails `work-item validate`.
- The pre-commit hook blocks a staged deletion of a `work-item.json`, so a
  qualified item could not be deleted at all.

### Option 5: qualify a stub `work-item.json` with a do-not-work status

Withdrawing would write a `work-item.json` for the request, so every item that
is not worked has a record with a `status`.

**Pros**

- One place for the status in every directory; request front matter stays as
  it is.

**Cons**

- work-item/v3 requires an objective, scope, non-goals, requirements with
  acceptance criteria, a branch context and more. A stub would have to invent
  them, which is planning work for a request nobody wants.
- It still needs a do-not-work value in the enum (or reuses `deferred`, with
  option 2's cons).
- An invented record would look like a planned item to every reader that does
  not check the status first.

## Chosen option

**Option 1: a `withdrawn` status, stored in the request front matter of a
request-only item and in the `status` of `work-item.json`, set by one
command.**

Reason: it is the only option in which each kind of directory keeps its status
in the record it already has, with the same value in both, while `work-item
list` still shows the item and its identifier is never reused. Option 2 costs
less but gives `deferred` two meanings. Option 3 holds the status twice.
Option 4 hides the item. Option 5 makes up planning records. The value is
`withdrawn`, not a new name such as `do-not-work`, because WI-0081 already
recommends `withdrawn` with this meaning.

### Where the value is stored

| Directory | Record | Stored value | Without it |
| --- | --- | --- | --- |
| Only `work-item-request.md` | The request's front matter | `status: withdrawn` | No `status` key: the item is `written`, as today. |
| `work-item.json` (with or without the request) | `work-item.json` | `"status": "withdrawn"` | Any other status, unchanged. |

In a request-only directory, `status` would be an optional front-matter key
whose only allowed value is `withdrawn`. `written` stays the absence of the
key, never a stored value. That way `work-item new` and every existing request
keep their meaning. A withdrawn request would look like this:

```markdown
---
title: An example request that is no longer needed
priority: medium
status: withdrawn
---

The request, unchanged.
```

work-item-request/v1 would gain that optional key, and the work-item status
enum would gain `withdrawn`. Both would change in place, as WI-0072 added
`priority` to work-item/v3: an optional addition that every existing document
still satisfies and that changes no existing value's meaning. If the
work-item/v4 schema planned by WI-0085 is on master first, it gains the value
too.

When a request is qualified, its directory gains `work-item.json` and that
file becomes the record. A withdrawn request is never qualified (see below),
so the two files never hold different statuses.

### How a user sets it

A new command, `sdlc work-item withdraw --work-item <ID> [--reason <text>]
[--json]`, would make one commit on master, the way `work-item new edit` does.
It would read the record from master only, commit with an isolated index and a
compare-and-swap on the master tip it read, and roll back as that command does.
The subject would be `<ID>: withdraw: <title>`, and `--reason` would become the
commit body.

- **Request-only item (`written`):** it adds `status: withdrawn` to the front
  matter and keeps the title, the priority and the body byte for byte. A
  legacy `# Title` request is converted to the front-matter format: the
  heading's title, `priority: medium` (the meaning of a request without a
  priority), `status: withdrawn`, then the body.
- **Item with `work-item.json` and status `planned`:** it sets `status` to
  `withdrawn` in `work-item.json`, provided the context branch does not exist.
- **Refused, with nothing changed:**
  - while the planning branch `<ID>-planning` exists, because planning in
    progress could later merge a `planned` record over the withdrawn request.
    The user deletes that branch first, or lets the planning merge and then
    withdraws the `planned` item;
  - for an item that has started (`active`, or its context branch exists),
    because abandoning work in progress also means dealing with its branch and
    worktree;
  - for `complete`, and any other status.
- **Already `withdrawn`:** it succeeds with no commit and reports
  `changed: false`, like a byte-identical `work-item new edit`.

`withdrawn` is terminal in the flow. To undo it, revert the withdraw commit,
which restores the previous request or `work-item.json` exactly.

### How `sdlc work-item list` shows it

`discoverWorkItems` would read the request's front-matter `status` and report
`withdrawn` when it is present, and `written` otherwise. For `work-item.json`
it reads `status` as today. A plain line would read:

```text
  WI-0200  withdrawn    An example request that is no longer needed
```

`withdrawn` would join `WORK_ITEM_LIST_STATUSES`, so `--status withdrawn`
lists exactly the withdrawn items of both kinds. The JSON shape
(`sdlc-cli-work-item-list/v1`) needs no change, because its `status` is any
non-empty string.

### How a withdrawn item is kept from being selected

| Selector | Change |
| --- | --- |
| `work-item next` | Passes over `withdrawn` items, as it does `complete` ones, without listing them as skipped. |
| `.claude/scripts/sdlc-dispatch-preview.mjs` and `sdlc work-item dispatch` | Before classifying a request-only item as `plan`, read its front matter; a withdrawn request gets stage `other` with the reason `withdrawn`. A `work-item.json` with status `withdrawn` already gets `other` today. |
| `sdlc-planner` | Its precondition, `written`, would exclude a withdrawn request explicitly. Dispatch never starts it for one. |
| `sdlc work-item start` | No change: it starts only `planned` items. |
| `dependsOn` | No change: `withdrawn` is not `complete`, so an item that depends on a withdrawn item stays blocked, and `work-item next` reports the dependency with status `withdrawn`. The user then removes the dependency or withdraws the dependant. |

Readers that must accept the new key without changing it:
`parseRequestDocument` (and the documented rule in work-item-request/v1),
`work-item summary` through it, and `work-item new edit`, which would keep the
`status` line byte for byte when it replaces the title or the body.
`work-item new` never writes `status`.

## Not part of this design

- `deferred` keeps its meaning and gains no request-side form.
- The other statuses of recommended-statuses.md are not adopted.
- Abandoning a started item (`active`, with a context branch) is left to a
  separate work item. WI-0135, "Add capability to abandon a work item", is a
  request on master without a body that may cover it.

## Follow-up

WI-0143, "Add sdlc work-item withdraw and a withdrawn status for work items
that will not be done", requests the implementation of the chosen option. It
was filed on master with `sdlc work-item new` (commit `a956f4d`).

This document is not yet listed in [README.md](README.md); WI-0143 asks for
that row.
