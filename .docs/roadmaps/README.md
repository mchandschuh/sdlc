# Roadmaps

A roadmap proposes future work for this repository. It is written from a review of the documents under `.docs/`,
divided into phases, and made of request files that can be filed as work items with `sdlc work-item new`. A roadmap
is a proposal: nothing in it is a work item until the user decides to implement a phase, or the whole roadmap, and
its requests are filed.

This guide says how a roadmap is structured, how to write one, and how a decision to implement a phase or the
entire roadmap is carried out, so that every roadmap is written and used the same way.

## Structure

```text
.docs/roadmaps/
  README.md                                   this guide
  <date>/
    README.md                                 the overview, for manual review
    <##>_<slug>/
      README.md                               the phase README
      <####>-work-item-request.md             one request file per proposed work item
```

### The parts of the path `.docs/roadmaps/<date>/<##>_<slug>/<####>-work-item-request.md`

| Part | Form | Meaning |
| --- | --- | --- |
| `<date>` | `YYYY-MM-DD` | The day the roadmap was proposed. One directory holds one roadmap. A later roadmap gets a new date directory; an earlier one is never renamed or rewritten (see "After the decision" for the three edits it may receive). |
| `<##>` | two digits, from `01` | The phase number. Phases are numbered in the order the roadmap proposes to reach them: `01` first. A phase may build on any phase with a lower number, never on one with a higher number. |
| `<slug>` | lowercase kebab-case, for example `non-blocking-questions` | A short name for the phase's milestone. The underscore separates it from the phase number. |
| `<####>` | four digits | The request number. The first two digits are the phase number, the last two the request's position in the phase, from `01`: `0203` is the third request of phase `02`. The number is unique within the roadmap and gives the order in which the requests are filed. It is not a work-item identifier: the work-item identifier (`WI-####`) is allocated by `sdlc work-item new` when the request is filed. |
| `-work-item-request.md` | fixed | Marks the file as a request document, the same document a filed work item keeps as `work-item-request.md`. |

Inside a roadmap, a request is named by its number, for example "request 0203". Outside the roadmap, and in the
body of a request, it is named with its roadmap, for example "roadmap 2026-12-01, request 0203", because the bodies are
filed into work items that outlive the roadmap.

### A phase is a milestone

Each phase is a milestone: a state of the repository that is reached when every request of the phase has been filed,
planned, implemented, reviewed and merged, that is, when each of its work items is `complete` on the primary branch.
The phase README states that state in one or two sentences ("Milestone"), so that whoever decides on the phase knows
what it buys, and whoever checks it later knows when it is reached. A phase holds at least one request.

### The overview: `.docs/roadmaps/<date>/README.md`

The overview is written for a person who reviews the roadmap by hand and decides what to implement. It holds:

1. **Summary**: what the roadmap proposes, and the direction (vision) that the reviewed documents share.
2. **Phases**: a table of every phase in phase-number order, with its milestone in one line, every request file it
   holds with title and priority, and a "Decision" column that stays empty until the user decides.
3. **Reviewed documents**: every document under `.docs/` outside `.docs/work-items/` and `.docs/roadmaps/` that
   existed when the roadmap was written, each with the phases that draw on it, or the statement that none does and
   why.
4. **Existing work items**: the filed work items the roadmap builds on or leaves a part of a document's plan to,
   with their status on the date of the roadmap, so that no phase duplicates them.
5. **Decisions for the user**: what the reviewed documents leave to the user and the roadmap does not decide.
6. **How to use it**: a pointer to this guide.

### The phase README: `.docs/roadmaps/<date>/<##>_<slug>/README.md`

Each phase README holds:

1. **Milestone**: the state that is true when the phase is done.
2. **Purpose**: why the phase is worth doing, with the evidence from the reviewed documents.
3. **Requests**: a table of the request files in request-number order, with title, priority, and what each one
   needs first (an earlier request of the roadmap, or an existing work item), and a column "Filed as" that stays
   empty until the request is filed.
4. **Before filing**: the existing work items and earlier phases the phase builds on, and the request drafts or open
   work items a request might duplicate, to check again when the phase is decided.
5. **Sources**: the reviewed documents and the sections the phase draws on.
6. **Not proposed**: follow-ups that the sources name and the phase deliberately leaves out, each with the reason.

### The rule every request file follows

Every `<####>-work-item-request.md` is a complete work-item request document:

- It is a front-matter document accepted by the work-item-request rule: `parseRequestDocument` in
  `src/core/work-item-request.ts`, documented by `schemas/work-item-request/v1/work-item-request.schema.json` and
  section 3.1 of `SKILL.md`. The first line is `---`; the YAML mapping holds `title` (one non-empty line, quoted when
  it contains `: ` or ` #`), `priority` (`urgent`, `high`, `medium`, `low` or `nit`), `authoredBy` (who wrote the
  roadmap, for example an agent's name) and `fromRepository` (the directory name of this repository); a closing `---`
  line ends it.
- It holds no `dependsOn`. `sdlc work-item new` refuses a `dependsOn` entry that names a work item without a
  `work-item-request.md` or `work-item.json` on master, and the requests of a roadmap have no work-item identifier
  yet. What a request needs first is written in its body (see "Depends on" below) and in the phase README.
- The body below the closing `---` line is the request in Markdown and is not empty. It has these sections:
  - **Observed need**: what the reviewed document found, with the document and section named;
  - **Required behavior**: what must be true once the work item is done;
  - **Scope limits**: what the work item must not do;
  - **Depends on**: the earlier requests of the roadmap (by roadmap and number) and the existing work items it
    needs first, or "Nothing.";
  - **Source**: the roadmap and request number, and the reviewed documents.
- It contains no line that starts with `//` followed by the test-case marker prefix outside a fenced code block:
  the pre-commit trace check reads such a line as a test-case marker.

Because the file holds `title`, `priority`, `authoredBy` and `fromRepository`, `sdlc work-item new --file` commits it
unchanged, byte for byte, as the new work item's `work-item-request.md`. `--request <file>` is not used: it writes the
whole file, front matter included, as the body under a second front matter.

## Writing a new roadmap

1. Create `.docs/roadmaps/<date>/` with today's date. Do not change an earlier roadmap; refer to it instead.
2. List every document under `.docs/` outside `.docs/work-items/` and `.docs/roadmaps/`, and read each one. Note the
   follow-ups each document names itself. A roadmap proposes work that the reviewed documents name; it does not
   invent features.
3. Check each follow-up against what exists: `sdlc work-item list --json` for filed work items and their statuses,
   `sdlc work-item list --search '<text>'` for a phrase, and the request drafts that wait for approval. A follow-up
   that a filed work item or a waiting draft covers is named under "Before filing" or "Not proposed", not proposed
   again. The documents can be older than the work items that implemented them; describe what a document says
   separately from the status on the roadmap's date.
4. Group the follow-ups into phases, each a milestone, and number the phases in the order they should be reached:
   a phase builds only on phases with lower numbers and on existing work items.
5. Write one request file per proposed work item, following the rule above, sized so that one work item can carry
   it. Number the files within their phase in the order they should be filed.
6. Write each phase README, then the overview.
7. Check every request file before committing: each must be accepted by `parseRequestDocument` with a non-empty
   body, and filing each one with `sdlc work-item new --file <path> --json` in a temporary Git repository with a
   `master` branch must create a request-only work item whose `work-item-request.md` has the file's title, priority
   and body. Never run that check against this repository's own `master`.
8. Commit the roadmap through a documentation work item, like any other change. Writing a roadmap files nothing.

## Deciding and implementing

The user decides, after reading the overview and the phase READMEs, to implement one phase, several, or the entire
roadmap, or none. Agents do not make that decision, and they do not file requests: an agent asked to help queues
request drafts for the user's approval, as its definition describes.

### Implementing one phase

1. Check that every phase it builds on is decided: its earlier phases are filed or complete, or the requests that
   need them can wait.
2. Read each request file of the phase again against the repository as it is now. Run the "Before filing" checks of
   the phase README: a request that a work item filed since the roadmap covers is not filed; a request whose source
   is out of date is corrected first. A correction is a commit to the request file before it is filed.
3. Set the priority. The front-matter `priority` is the roadmap's proposal; change it in the file before filing, or
   afterwards with `sdlc work-item update-priority --work-item <id> --priority <priority>`.
4. File the requests in request-number order, from a checkout of the repository on `master`:

   ```bash
   sdlc work-item new --file .docs/roadmaps/<date>/<##>_<slug>/<####>-work-item-request.md --json
   ```

   From another directory, name the repository with `--repository-root <path>`. Each call commits the file
   unchanged as `.docs/work-items/WI-####/work-item-request.md` on `master`, with the subject
   `WI-####: request: <title>`, and prints the new work-item identifier.
5. Dependencies: the body of each request names what it needs first. The planner reads it and declares
   `dependsOn`, or records a planning wait, as the planning rules say. To make dispatch hold a request until a
   prerequisite filed before it has a plan, file the prerequisite first, copy the request file, add
   `dependsOn: [WI-####]` with the prerequisite's identifier to the copy's front matter, and file the copy with
   `--file`. The roadmap's own file stays without `dependsOn`.
6. Record what was filed (see "After the decision").

### Implementing the entire roadmap

Implement the phases one after another, in phase-number order, each as above. Filing every phase at once is allowed,
in phase and request order, so that earlier requests get lower work-item identifiers; the planner then waits where a
request needs an earlier one, and the phase order remains the order of the milestones.

### After the decision

A roadmap is a record of what was proposed, so it changes only in three ways after it is committed:

- a request file that has not been filed yet may be corrected in its text or its priority before it is filed, when
  the decision to file it finds it out of date (steps 2 and 3 of "Implementing one phase");
- the "Filed as" column of a phase README gets the work-item identifier of each request filed from it, or, for a
  request not filed because a work item filed since covers it, "not filed: covered by WI-####"; and
- the "Decision" column of the overview's phase table gets the user's decision per phase: implemented, deferred,
  or not pursued, with the date.

A request file that has been filed is never changed again: the filed work item's `work-item-request.md` is the
record from then on.

Any other change of direction is a new roadmap under a new date, which names the earlier roadmap and the phases it
replaces.

## Roadmaps in this directory

| Roadmap | Written by |
| --- | --- |
| [2026-12-01](2026-12-01/README.md) | WI-0182 |
