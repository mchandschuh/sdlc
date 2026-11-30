# Planning context methodology

## Purpose

A work item is planned from its request and the code the request touches. What the planner does not see is
the rest of the repository that depends on that code: the behaviors earlier work items promised and pinned
with tests, the open work items that change the same files, and the work items that wait on the ones being
changed. A plan that misses them is found out late: by a failing test during implementation, by a scope
request for a test file nobody listed, by a review finding, or by a merge conflict with another branch.

This document describes ideas for a **pre-planning step** that looks for those areas before the plan is
written. The step is run only when a work item may affect other areas of the codebase. It searches and
traverses what the repository already traces, the `SDLC-TEST-CASE` markers that link tests to the test
cases of test-strategy tasks, and the `dependsOn` declarations of work items, and it writes a **report** in
the work item directory. The planner, `sdlc-planner`, consults the report and decides for each area of
concern whether it needs an additional requirement in the current work item, a new work item that has to
be addressed first, or neither.

The request that asked for this document calls the markers `SDLC-TEST-TRACE`. The marker the repository
uses, and the one this document means throughout, is `SDLC-TEST-CASE`.

This is a research document. Nothing it describes is implemented, and it changes no command, schema, hook,
script, agent definition, or other work item. Every statement about the tooling carries one of three
labels:

- **Today**: the tooling on the primary branch behaves this way now. The source file is cited.
- **Planned (WI-####)**: an existing work item that has not landed yet will add the behavior.
- **New (N-#)**: an idea this document proposes, listed in [Adoption](#adoption).

## Terms

- **Marker**: a source line `// SDLC-TEST-CASE: <test-case id>`, placed above a test.
- **Test case**: an entry of `result.testCases` in a test-strategy task record, with an id of the form
  `<WI>-<8 digits>_TC-<NAME>`, for example `WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY`.
- **Strategy task**: the test-strategy task record that defines a test case; its task id is the part of the
  test-case id before `_TC-`, for example `WI-0064-10000000`.
- **Seed**: the paths, exported symbols, command names, schema ids and user-visible messages the planner
  expects the work item to change, written down after reading the request and the code. The seed is the
  planner's first impact estimate; the implementation task's `ownedPaths` is its final form.
- **Area of concern**: one place outside the seed's direct reach that the change may affect, with the
  evidence that connects it to the seed.
- **Open work item**: a work item that is not `complete`: request-only, `planned` or `active`.

## What the repository traces today

These facts bound what the step can find without new tooling. Each was checked against the source on the
context branch of this work item.

1. **Today**: a marker is a line made of optional whitespace, `//`, optional whitespace,
   `SDLC-TEST-CASE:`, whitespace and one qualified test-case id, and nothing else but trailing whitespace.
   Any other line that starts with that prefix is a malformed marker. In `.md` and `.markdown` files,
   lines inside fenced code blocks are documentation, not markers.
   (`src/core/staged-test-case-markers.ts`: `MARKER_PREFIX`, `MARKER`, `scanMarkers`, `fencedLines`.)
2. **Today**: a marker is linked to its test case, strategy task and work item only through the shape of
   its id. The id names the test case; the part before `_TC-` is the strategy task id; that task id
   without its `-<8 digits>` suffix is the work item. The test case is the entry with that id in
   `result.testCases` of the strategy task record under `.docs/work-items/<WI>/steps/`.
   (`src/core/test-case-correlation.ts`: `TEST_CASE_ID`, `taskUidOf`, `workItemOf`, `loadStrategies`.)
3. **Today**: nothing in the marker or in the code links a marker to the test function below it, or a test
   to the production code it exercises. That the marker sits directly above its test, that the test's
   title contains the id, and that every test a work item adds or modifies carries exactly one marker,
   naming a test case of that work item's own strategy (apart from entries of a list an existing test
   pins), are rules for the implementer (`.claude/agents/sdlc-implementer.md`, "Test cases and trace
   markers"). Where a test lives is recorded separately, in the implementation task's
   `result.implementation.testImplementations`, whose entries require `testCaseRef` and `path` and may give
   `selector` and `traceMarker` (`schemas/sdlc-task-implementation/v1/sdlc-task-implementation.schema.json`).
4. **Today**: `sdlc hook precommit testCase` checks markers when a commit is made. The pre-commit hook runs
   it when the commit stages a task record or a line containing `SDLC-TEST-CASE:`
   (`scripts/git_hooks.mjs`: `testCaseTraceCheckNeeded`). It reads the index, and it checks only the
   markers the commit adds or deletes, the test-case definitions the commit removes, and the task-status
   transitions the commit stages. Its findings are `TEST_CASE_UNDEFINED`, `TEST_CASE_AMBIGUOUS`,
   `DUPLICATE_MARKER`, `REQUIRED_MARKER_REMOVED`, `MARKER_ORPHANED`, `MALFORMED_MARKER` and
   `REQUIRED_MARKER_MISSING` (`src/core/test-case-correlation.ts`: `correlateStagedTestCaseMarkers`). In
   particular, deleting the only marker of a minimum required test case that the staged strategy defines
   as `executable` is refused unless the same commit restores the marker, reclassifies the case, or
   removes it from its strategy.
5. **Today**: `sdlc work-item trace --work-item <WI>` builds, for one work item, the matrix of its
   acceptance criteria against its test cases. It joins each acceptance criterion to the test cases that
   cover it through the strategy's `acceptanceCriterion` inputs, the strategy requirements whose
   `inputRefs` name those inputs, and the coverage entries whose `requirementRefs` name those requirements
   and whose `testCaseRefs` name the cases. It adds the implementation tasks' `testImplementations` and
   `verification.tests` entries, and it lists every marker of each test case in the committed tree (HEAD)
   with its `path:line`. Records are read from the working tree, markers from HEAD, and nothing is
   written. (`src/core/work-item-trace.ts`: `buildWorkItemTrace`, `committedMarkers`.)
6. **Today**: `sdlc ref resolve --ref <strategy task>#test-case/<id>` resolves a test case to its
   definition, for example `WI-0064-10000000#test-case/WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY`
   (`src/core/reference-resolution.ts`).
7. **Today**: no command goes from code to work items. Facts 2, 5 and 6 go from a test-case id to its work
   item and from a work item to its markers, but no command lists the markers in a given file, or the work
   items whose markers a test file holds.
8. **Today**: not every test carries a marker. On this branch, `tests/work-item-next.test.ts` has 23 tests
   and 23 markers, of test cases of WI-0064, WI-0073, WI-0142, WI-0152 and WI-0156, all `complete`;
   `tests/cli.test.ts` has 83 tests, counting an `it.each` table as one, and 20 markers. A test without a
   marker is not traced to any work item.
9. **Today**: a work item declares the work items it depends on in the optional root `dependsOn` array of
   its `work-item.json`: bare work-item ids, and in work-item/v4 also global work-item references to any
   repository. Dependencies are never inferred (`schemas/work-item/v4/work-item.schema.json`). This is a
   different contract from the `dependsOn` of a task envelope, which lists task ids inside one work item
   and is read by `task linearize` and `task next` (`src/core/dependency-graph.ts`).
10. **Today**: four readers use the work-item `dependsOn`:
    - `sdlc work-item validate` resolves every entry, reports duplicates, a self dependency and
      unresolvable entries, and walks the declared dependencies depth-first from the validated work item to
      report cycles. It reads another repository's work item from the primary branch of the checkout the
      `repositories` registry names, and keeps the entry `pending` when that repository is not available
      (`src/core/work-item-dependencies.ts`: `validateWorkItemDependencies`).
    - `sdlc work-item next` skips a work item while a work item in its `dependsOn` is not `complete`
      (`src/core/work-item-next.ts`).
    - The dispatch classifiers classify a planned or active work item `blocked` while an entry is not
      complete on the primary branch of its repository (`src/core/work-item-dispatch.ts`,
      `.claude/scripts/sdlc-dispatch-preview.mjs`).
    - The dispatch preview also computes, at classification time, each work item's `unblocks`: the open work
      items that transitively wait on it through `dependsOn`, the front-matter `dependsOn` of requests,
      recorded planning waits and re-review holds. It uses them to order the start list and writes none of
      it to a record (`.claude/scripts/sdlc-dispatch-preview.mjs`).
11. **Today**: a request may name the work items it depends on in the `dependsOn` of its front matter
    (`src/core/work-item-request.ts`, written by `work-item new --depends-on` in
    `src/core/work-item-new.ts`). Dispatch holds a request-only work item `blocked` until each of them has a
    `work-item.json` (`src/core/work-item-dispatch.ts`). The planner treats the list as a hint to confirm,
    extend or correct. When the plan needs a work item that has no `work-item.json` yet, the planner records
    a planning wait with `sdlc-orchestrator-state.mjs wait-planning`, which accepts only work-item ids and
    keeps the wait in the orchestrator state, not in a committed record
    (`.claude/agents/sdlc-planner.md`, section 3 step 2; `.claude/scripts/sdlc-orchestrator-state.mjs`).
12. **Today**: only the forward direction is recorded. To find the work items that depend on a given one,
    every `work-item.json` has to be read; the preview's `unblocks` is computed and dropped.
    **Planned (WI-0171)**: `.docs/work-item-dependents.json`, a map from each work item to the work items
    whose `dependsOn` names it, rebuilt by a new `sdlc work-item update-dependents` command; entries that
    name another repository's work item are not recorded. WI-0171 is `active` and has not reached the
    primary branch.
13. **Today**: the planner compares the request with every open work item, finds the tests that pin what
    the change touches by searching the test directory for the function, list, command name or message it
    touches, puts those test files in `ownedPaths`, and names in its Decisions section the open work items
    whose `ownedPaths` overlap its own (`.claude/agents/sdlc-planner.md`, section 3 steps 2 and 5). It does
    not read markers.
14. **Today**: a work item is request-only when its directory holds exactly `work-item-request.md`. The
    pre-commit hook classifies it that way from the index (`scripts/git_hooks.mjs`:
    `classifyRequestOnlyWorkItems`), `work-item trace` and `work-item validate` word their error that way
    (`src/core/work-item-trace.ts`: `missingWorkItemRecordError`), and the planner requires it on the
    primary branch (`.claude/agents/sdlc-planner.md`, "Your prompt"). A directory with any other file and no
    `work-item.json` is validated and refused. Task records are read only from `stepsPath`
    (`src/core/discovery.ts`: `discoverTasks`), so other files in the work item directory are not task
    records; `strategy-review/round-<n>.json`, which the strategy reviewer commits there, is the precedent.
15. **Today**: agents queue requests for new work items as drafts in
    `.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md` of a repository's main checkout; the
    user approves or rejects each one, and `sdlc-request-filer.mjs` files the approved ones
    (`.claude/scripts/sdlc-orchestrator-lib.mjs`: `REQUEST_DRAFTS_DIRECTORY`). The agent definitions use
    drafts only for requests to the sdlc repository about defects in the sdlc tooling
    (`.claude/agents/sdlc-planner.md`, "sdlc defects and missing features").

## The pre-planning step

The step runs in stage `plan`, inside the planning worktree, after the planner has scoped the work item and
read the request and the code (section 1 of `.claude/agents/sdlc-planner.md`), and before it writes
`work-item.json`. It is read-only except for the report. It reads the primary branch as the planning branch
was cut from it, so every planner run sees the same trees. **New (N-1)**: the planner definition gains the
step; until then nothing runs it.

### When it runs and when it is skipped

The step costs reading time, so it runs only when there is a reason to suspect that the work item affects
code beyond its own seed. The planner first writes down the seed, then runs it when any of these holds:

- **A seed path is shared.** A seed path is an existing file, not a new one, and a test file that refers to
  it (search S-1 below, which is cheap: a few `git grep` runs) carries a marker of another work item.
- **The tier says so.** The planner classified the work item `moderate` or `high`: it changes several
  modules or a public command's behavior, or a schema, a Git hook, an agent guard, merge or lock behavior,
  or an invariant.
- **The request names a dependency.** The request's front matter declares `dependsOn`, or its prose names
  another work item or another repository.

The step is skipped, and no report is written, when none of these holds. Typical cases are a work item that
changes documentation only (this one is an example), a work item whose seed paths are all new files, and a
`routine` work item whose seed paths no marked test refers to. The planner then states in the Decisions
section of the planning commit which conditions it checked and that none held, so the strategy reviewer
can see that skipping was a decision and not an omission.

In stage `plan-revise` the report of the first run is kept. The step runs again only when the revision
changes the seed, or when the planner merged the primary branch into the planning branch, which can bring
new markers, new work items and new dependencies.

### Searches and traversals

Each search below states what it reads, how it can be done with today's tooling, and what it identifies.
The searches run in order, because each later one starts from what an earlier one found.

**S-1. Code to tests.** For each seed path, find the test files that refer to it: the import specifier of a
module (for example `../src/core/work-item-next.js`), its exported symbols, the command name of a CLI
command (`work-item next`), its golden help file under `tests/fixtures/cli-help/`, the characterization rows
in `tests/support/cli-command-fixture.ts`, and user-visible messages the change rewords. Today this is a text
search (`git grep` on the primary branch); fact 3 means nothing records it. It identifies:

- the test files the change will probably have to modify, which belong in the implementation task's
  `ownedPaths` so the implementer does not have to stop for a scope request;
- test files that pin a list the change extends (as `tests/command-discovery.test.ts` pins the command
  modules), where the implementer adds an entry without a marker;
- the starting set for S-2 and S-3.

**S-2. Tests to markers to test cases to work items (the marker traversal).** Scan each test file from S-1 in
the committed tree of the primary branch for markers, with the rules of fact 1, and record each marker's
test-case id and `path:line`. From each id derive its strategy task and work item (fact 2), resolve the test
case (fact 6) to read its title, purpose, expected outcome, `procedure.executionMode`, `requirementLevel`,
and whether its strategy lists it in `minimumRequiredTestCaseRefs`, and run `work-item trace` for its work
item (fact 5) to find the acceptance criterion the test case proves, by selecting the rows whose marker
locations lie in the S-1 files. Read the work item's status from its `work-item.json`. All of this works
today with `git grep`, `ref resolve` and `work-item trace`; **New (N-2)** is one read-only command that does
it for a list of paths. For older work items `work-item trace` usually exits 1, because their records lack
what it checks, but its rows still carry the join: on this branch, `work-item trace --work-item WI-0064`
reports 47 rows and 39 gaps (for example `EXECUTION_MISSING`) and exits 1, and the row of
`WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY` still names its acceptance criteria `WI-0064_REQ_001_AC_001`
to `WI-0064_REQ_001_AC_004` and its marker at `tests/work-item-next.test.ts:260`. The step reads the rows
and ignores the exit status. It identifies:

- **Behavior contracts**: acceptance criteria of `complete` work items that the change may break. Each is a
  potential regression, or, when the request asks for different behavior, a contradiction the plan must
  resolve on purpose.
- **Marker conflicts**: tests the plan would modify that carry another work item's marker. The implementer
  must put this work item's own marker on every test it modifies (fact 3), replacing the marker there. But
  replacing the only marker of another work item's minimum required `executable` test case is refused at
  commit (fact 4), and this work item cannot reclassify a test case in another work item's strategy. The
  plan then has to add a new test instead of changing the old one, or the conflict needs a decision outside
  this work item.
- **Concurrent behavior changes**: markers of open work items, whose own branches are changing or will
  change the same behavior.

**S-3. Untraced tests.** List the tests in the S-1 files that carry no marker (fact 8). It identifies behavior
that is tested but owned by no traced work item: the plan cannot point to an existing acceptance criterion
for it, so if the change alters that behavior, the plan has to state the new behavior itself.

**S-4. Open work items on the same paths.** Read the `ownedPaths` of the implementation tasks of every
planned or active work item (in `governance.ownedPaths` of each task record) and intersect them with the
seed and the S-1 files; search the request bodies of request-only work items for the seed's paths, command
names and messages. Today the planner does a version of this by hand (fact 13). It identifies:

- open work items that change the same files, which are ordering notes and likely merge conflicts, and
  sometimes dependency candidates when one item needs the other's behavior first;
- requests not yet planned that will touch the same area, whose plans this one may need to wait for.

**S-5. Forward `dependsOn` traversal.** Starting from the request's front-matter `dependsOn` and from every
work item found by S-2 and S-4, follow `dependsOn` transitively through each `work-item.json` (fact 9), the
way `work-item validate` walks them (fact 10). Entries naming another repository's work item are read
through the `repositories` registry, and are noted as unavailable when that repository is not registered.
It identifies:

- prerequisites that are not `complete`: dependency candidates for this work item (when they have a
  `work-item.json`), or planning waits (when they are request-only, fact 11);
- dependencies that would close a cycle if this work item declared them: if a candidate already depends,
  directly or transitively, on this work item, declaring it would make `work-item validate` fail;
- dependencies on other repositories, which this repository cannot change and can only wait for.

**S-6. Reverse `dependsOn` traversal.** For each work item whose behavior S-2 found the change may alter,
find the work items whose `dependsOn` names it, and repeat for theirs. Today that means reading every
`work-item.json` and the front matter of every request (fact 12); **Planned (WI-0171)** makes it one lookup
in `.docs/work-item-dependents.json`. It identifies:

- open dependents whose plans assume the current behavior: if the change alters it, their requirements or
  test cases may no longer hold, and their planners or implementers need to know;
- how far a change to a contract reaches, which tells the planner whether the change is still the size the
  request implies.

Dependents in other repositories stay invisible: nothing in this repository records them, and WI-0171 does
not either.

### What the step does not do

The step does not change the seed, write requirements, declare dependencies, record planning waits or
queue drafts: those are the planner's decisions, made from the report. It runs no tests, and it does not
prove that an area of concern is affected, only that the traced links connect it to the seed.

## The report

### Path and when it is written

The report is `.docs/work-items/<ID>/planning-context.md`, in the directory of the work item being planned.
It is written in the planning worktree on the branch `<ID>-planning` and committed in the planning commit,
together with `work-item.json` and the task records. It is never committed to the primary branch on its own,
so the work item directory on the primary branch never holds a report beside the request without a
`work-item.json`, which would break the request-only rule of fact 14. It is not written under `steps/`,
where task discovery would read it as a task record, nor under `strategy-review/`, which belongs to the
strategy reviewer. When the planner replaces its planning commit in stage `plan-revise`, the report is
staged again with the rest of the directory. It reaches the primary branch with the merged plan, where the
implementer and reviewer can read it too.

### Contents

The report is Markdown, written for the planner and the strategy reviewer to read. It has:

1. **Header**: the work item id, the primary-branch commit the step read, the condition from
   [When it runs](#when-it-runs-and-when-it-is-skipped) that made it run, and the seed.
2. **Searches run**: each search S-1 to S-6 with the command or query it ran and the number of hits, or why
   it was not run (for example S-6 when S-2 found no behavior the change may alter).
3. **Areas of concern**: one section per area, headed `AOC-<n>: <short title>`, with:
   - **Kind**: `behavior-contract`, `marker-conflict`, `concurrent-change`, `untraced-behavior`,
     `prerequisite`, `cycle-risk` or `dependent`, after the search that found it.
   - **Paths**: the files of the area.
   - **Evidence**: every link that connects the area to the seed, each of one kind: a marker as its
     test-case id and `path:line`; a test case as its `<strategy task>#test-case/<id>` reference with its
     execution mode and requirement level; a work item as its id and status; an acceptance criterion as its
     id; a dependency edge as `<WI> dependsOn <WI>`; an `ownedPaths` overlap as the task id and path.
   - **Concern**: one or two sentences on what may go wrong.
   - **Decision**: left empty by the step and filled in by the planner (next section).

The report names markers by their test-case id and location only. It never copies a marker line: a line of
the report that started with `//` and `SDLC-TEST-CASE:` outside a fenced code block would be read as a
marker (fact 1), either a duplicate of the real one or a malformed one that blocks the commit.

A shortened example, for a work item that changes how `work-item next` orders candidates (the evidence is
real, from this branch; the work item is hypothetical):

> **AOC-1: dependency-skip behavior of work-item next**
> - Kind: `behavior-contract`
> - Paths: `src/core/work-item-next.ts`, `tests/work-item-next.test.ts`
> - Evidence: `WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY` at `tests/work-item-next.test.ts:260`;
>   test case `WI-0064-10000000#test-case/WI-0064-10000000_TC-SELECT-AFTER-DEPENDENCY` (executable,
>   required: the first run selects the dependency and skips the dependent, the second selects the
>   dependent); acceptance criteria `WI-0064_REQ_001_AC_001` to `WI-0064_REQ_001_AC_004`; work item
>   WI-0064 (`complete`); 22 further markers in the same file, of WI-0064, WI-0073, WI-0142, WI-0152 and
>   WI-0156, all `complete`.
> - Concern: the new ordering could select a candidate whose dependencies are not complete, which the
>   WI-0064 test cases prove never happens.
> - Decision: neither. The change orders the ready candidates only; the skip rule is unchanged, and an
>   existing-behavior criterion in this plan keeps the WI-0064 tests passing unmodified.

## How sdlc-planner consults the report

The planner reads the report after the step and before it fixes the requirements. For every area of
concern it makes exactly one of three decisions and writes it in the area's **Decision** field, with the
reason, and in the Decisions section of the planning commit.

**An additional requirement in the current work item.** Chosen when the area is something the change
necessarily alters and the request covers it: a behavior contract the requested behavior contradicts, or
untraced behavior the change alters. The plan then states the new behavior as a requirement with an
acceptance criterion, puts the affected test files in `ownedPaths`, and says how their assertions change.
For a marker conflict it plans a new test with this work item's marker rather than a change to the marked
one. The planner's proportion rules still apply: every requirement traces to a sentence of the request,
plus at most one criterion that existing behavior is otherwise unchanged. An area that would need a
requirement no sentence of the request supports is not handled here; it is a candidate for a new work item.

**A new work item that must be addressed first.** Chosen when the area needs a change the request does not
ask for, or a change that has to land before this work item can be planned or implemented completely. The
planner then decides which of the two it blocks:

- **Blocks implementation**: the needed work item exists and has a `work-item.json`. The planner declares
  it in `dependsOn`, and dispatch holds this work item's implementation until it is `complete` (fact 10).
- **Blocks planning**: the needed work item is request-only, or its plan decides something this plan
  depends on. The planner records a planning wait on it and stops, as it does today (fact 11).
- **Does not exist yet**: today the planner can neither file a work item nor wait for one that has no id
  (fact 11, fact 15), so it asks the user with `flag`, naming the area and the work item it proposes.
  **New (N-5)**: the planner queues a request draft in the main checkout of the repository the work item
  belongs to and records a wait on the draft, which becomes a planning wait on the work item once the draft
  is filed.

**Neither.** Chosen when the evidence connects the area to the seed but the change does not alter what the
area depends on: the test imports the module for a function the change leaves alone, the dependent relies on
behavior the change keeps, or an open work item only shares a file. A shared file is an ordering note in the
Decisions section, not a dependency, as the planner's rules already say. The reason is still written down,
so the strategy reviewer can check it.

The strategy reviewer reads the report with the plan. **New (N-4)**: its checklist gains an item: every area
of concern has a decision and a reason, every `additional requirement` decision appears as a requirement,
and every `new work item` decision appears as a `dependsOn` entry, a planning wait or a flag.

## Limits

- The traversal starts at tests, not at production code, because the code-to-test link is not recorded
  (fact 3). S-1 is a text search and misses tests that reach the code indirectly, for example through the
  CLI launcher or a shared helper. The report's evidence shows how each link was found, so a missed one is
  visible as a gap, not hidden.
- The acceptance criteria S-2 finds are only as complete as each work item's strategy records them.
  Coverage maps test cases to strategy requirements, so one test case can be listed for several acceptance
  criteria (four in the WI-0064 example), and older work items report trace gaps.
- Untraced tests (S-3) carry no acceptance criterion. The report can say that a behavior is tested, but not
  which work item promised it or why.
- Markers are read from the committed tree of the primary branch. Markers on unmerged context branches are
  invisible; S-4 covers those work items only through their `ownedPaths`.
- The reverse traversal (S-6) is a full scan until WI-0171 lands, and it never sees other repositories.
- The step finds candidates. Whether an area is really affected is the planner's judgment, and is proven
  only by the tests the work item runs.

## Adoption

None of these is filed; each would be its own work item. The step only makes sense for a request that will
be planned, so it would run after the pre-plan acceptance stage that WI-0154 (planned) designs, once that
stage exists; WI-0154 writes the design and files its work items, and implements no stage itself.

- **N-1**: the planner definition gains the step, its run condition and skip statement, the report path, and
  the per-area decision, in `.claude/agents/sdlc-planner.md`, with the SKILL.md text that describes planning.
- **N-2**: a read-only command that, for a list of paths, lists the markers in them with their test cases,
  strategy tasks, work items, statuses and acceptance criteria (S-2 in one call), reusing `scanMarkers` and
  the trace join of `buildWorkItemTrace`.
- **N-3**: once the report format has been used on a few work items, a schema for it, if the reviewer or a
  command needs to check it mechanically; until then Markdown is enough.
- **N-4**: the strategy reviewer's checklist item for the report.
- **N-5**: request drafts for the repository being planned, queued by the planner, and a planning wait that
  can name a draft until it is filed.
- S-6 depends on **WI-0171** (Planned) for the reverse map.
