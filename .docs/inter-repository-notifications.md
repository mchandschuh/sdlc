# Inter-repository notifications

## Purpose

Repositories that use the sdlc tooling depend on each other. A work item in one repository can wait for a
work item in another, and sometimes a whole repository has to wait: it should start no new work until a
critical bugfix lands in a library it uses. This document compares ways for a repository to learn that a
work item in another repository changed status. It recommends one option, gives the plan to build it,
and walks the critical-bugfix example through that option.

The goal is more efficient dispatching. Agents should not start on work that has to wait, waiting work
should start soon after what it waits for has landed, and nobody, human or agent, should have to
remember to check the other repository.

This is a research and planning document. Nothing it plans is implemented, and it changes no command,
script, schema, or agent definition. Every statement about the tooling is marked with one of three
labels. The mechanics described for each option are proposals unless they are marked **Today**.

- **Today**: the tooling on the primary branch behaves this way now. The source file is cited.
- **Planned (WI-####)**: an existing work item that has not landed yet will add the behavior.
- **New (F-#)**: a follow-up change this plan proposes, listed in [The plan](#the-plan).

## Terms

- **Dependent repository**: the repository that waits. In the example, `app`.
- **Dependency repository**: the repository that holds the work item being waited for. In the example,
  `lib`.
- **Global work-item reference**: the `sdlc/reference/v1` form
  `sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI>`. The repository ID is what
  `repositoryIdentifier` returns: the normalized origin URL, or `local/<basename of the repository root>`
  when the repository has no origin. **Today**: `src/core/global-reference.ts`.
- **Transient**: nothing is committed, queued, or replayed to carry the notification. Whenever it is
  needed, the state is derived again from records that already exist: the committed `work-item.json` of
  each repository, plus the orchestrator's runtime state in the Git common directory, which is never
  committed. A notification that nobody receives is simply gone. Because the state can be derived again
  at any time, losing it does no harm. The request asks for this ("we don't need to have durable
  communications"), and it is the bar each option is measured against.

## What the tooling does today

These facts limit every option. Each was checked against the source on this branch.

1. **Declaring a dependency on another repository.** A work-item/v4 `dependsOn` entry can be a bare ID,
   which names a work item in the same repository, or a global work-item reference, which can name a work
   item in another repository. **Today**: `classifyDependency` and `GLOBAL_WORK_ITEM` in
   `src/core/work-item-dependencies.ts`.
2. **Only validation reads other repositories' records.** `work-item validate` resolves an entry
   that names another repository's work item through the `repositories` registry (WI-0151, complete):
   - `ForeignWorkItemReader` finds the first registered checkout whose `repositoryIdentifier` equals the
     entry's repository ID.
   - It reads `.docs/work-items/<WI>/work-item.json` from that checkout's `master`, otherwise `main`, with
     `git ls-tree` and `git cat-file`. It never reads the working tree and never fetches.
   - An unavailable repository (not registered, checkout missing, no primary branch) leaves the entry a
     `pending` reference, which does not fail validation.
   - A missing, request-only, or unreadable work item fails validation.

   **Today**: `src/core/foreign-work-items.ts`, and `validateWorkItemDependencies` in
   `src/core/work-item-dependencies.ts`. The reader is TypeScript inside the CLI. `work-item next` and the
   dispatch classifiers do not use it (facts 3 and 4).
3. **`work-item next` refuses such an item.** It never selects a work item that has a foreign
   `dependsOn` entry, and it reports a finding ("... which is not read"). **Today**:
   `readSelectionFacts`, `unevaluableFinding`, and `isSelectable` in `src/core/work-item-next.ts`.
4. **Dispatch blocks such an item forever.** The interim classifier the dispatcher uses
   (`classify` in `.claude/scripts/sdlc-dispatch-preview.mjs`) and the `work-item dispatch` command
   (`src/core/work-item-dispatch.ts`) both build the path `.docs/work-items/<entry>/work-item.json` from
   the raw `dependsOn` string. A global reference names no such path, so the dependency never reads as
   `complete`. A planned item stays `blocked`, and an item awaiting rework stays `blocked`, until someone
   removes the entry by hand. **Today**. WI-0152 plans to read the dependency from the primary branch of
   the other repository's registered checkout instead. **Planned (WI-0152)**.
5. **Dependencies block only two stages.** In the classification, an incomplete dependency changes only
   the `implement` stage (a planned item with no branch commits) and the `rework` stage to `blocked`.
   Planning, review, and integration go ahead. **Today**: `classify` in
   `sdlc-dispatch-preview.mjs`.
6. **The classification reads committed objects only.** It reads the primary branch and each planning
   and context branch with `git cat-file --batch`, never a working tree. **Today**: the header comment and
   `CommittedObjects` in `sdlc-dispatch-preview.mjs`.
7. **The dispatcher already polls, and only wakes on change.**
   - The entry session (`sdlc-claude-entry`) runs `.claude/scripts/sdlc-dispatch-watch.mjs` under
     Claude Code's Monitor tool, and also a cron task every 15 minutes as a safety net.
   - The watch classifies the repository every `--interval` seconds (default 60, at least 10).
   - It prints one JSON line (`event: "dispatch-changed"`) only when `actionableSignature` changes. The
     signature covers the `start` list, the `needs-user` items, and the `needs-user` attention entries.
   - Each line wakes the session, which runs one dispatch cycle.
   - The polling itself costs no model turns: it is a Node process reading Git objects.

   **Today**: `sdlc-dispatch-watch.mjs`, and the Start and Dispatch cycle sections of
   `.claude/agents/sdlc-claude-entry.md`.
8. **Runtime state is local and transient.** Nothing here is ever committed:
   - The entry lock, claims, per-item state such as flags, and the event log (`events.jsonl`) live under
     `<git-common-dir>/sdlc-orchestrator/` in each repository.
   - The integrator, main-checkout, and steward locks are `<git-common-dir>/sdlc-<name>.lock/`.

   **Today**: the header of `.claude/scripts/sdlc-orchestrator-lib.mjs`, and `lockDirectory`.
9. **Nothing holds new work for a whole repository.**
   - The only repository-wide hold is for integrations. While the gate result recorded with
     `sdlc-orchestrator-state.mjs primary-gates` for the primary branch's tip failed, every `integrate`
     item is listed `blocked`, and one `primary-gates-failed` attention entry asks the user. **Today**:
     `holdIntegrationsWhilePrimaryFails` in `sdlc-dispatch-preview.mjs`, and `readPrimaryGates` in
     `sdlc-orchestrator-lib.mjs` (WI-0097).
   - `flag` sends one work item to `needs-user` (`sdlc-orchestrator-state.mjs`).
   - Every cap must be an integer of at least 1. `validateConfig` in `sdlc-orchestrator-lib.mjs`
     enforces this, and `scripts/launch.mjs` refuses the configuration otherwise, so no role can be
     paused with a cap of 0.
   - To stop all new planning and implementation, someone has to flag every waiting item one by one or
     stop the dispatcher. **Today**.
10. **A registry of local checkouts exists.**
    - `scripts/install.mjs` records every repository it runs in as `repositories[<basename>] = <root>` in
      `~/.sdlc/config.json`.
    - Two things read that map: the `sdlc --repository <name>` selection, and `work-item validate` through
      `ForeignWorkItemReader` (fact 2).

    **Today**: `src/core/repository-selection.ts`, `src/core/configuration.ts`, and
    `src/cli/commands/work-item/validate.command.ts`.
11. **Filing in another repository works.**
    - `sdlc --repository <name> work-item new --title ... --request ... --priority ... --json` commits
      `.docs/work-items/<ID>/work-item-request.md` to that repository's `master`, with the subject
      `<ID>: request: <title>`.
    - Its `cli-work-item-new/v1` report gives the new `workItemId`. **Today**: `src/cli/main.ts` and
      `src/core/work-item-new.ts`.
    - The agent guard allows `work-item new` to the planner, implementer, reviewer, integrator, and
      steward roles. It refuses it to the dispatcher (the entry session), to the strategy and
      scope-request reviewers, and to read-only agents. **Today**: `sdlcAction`, `isReadOnlyViolation`,
      and `checkBash` in `.claude/hooks/sdlc-agent-guard.mjs`.
12. **A request records nothing about the repository that waits for it.**
    - The front matter of a request holds only `title` and `priority` (`src/core/work-item-request.ts`).
      **Today**.
    - Until the item is qualified it has no `work-item.json`. `ref resolve --ref <ID> --json` on such a
      request-only item exits 1 with an `ENOENT` finding and prints no global reference. **Today**:
      checked on a request-only item of this repository.
    - WI-0150 plans `authoredBy` and `fromRepository` front-matter keys. **Planned (WI-0150)**.
13. **Completion means complete on the primary branch.**
    - The reviewer sets the work item to `complete` on its context branch.
    - The integrator lands the branch with `git merge --no-ff` in the main checkout. The dependency's
      `work-item.json` therefore reads `complete` on the primary branch of that checkout as soon as the
      merge commit exists.
    - The `post-merge` hook only prints a reminder.

    **Today**: `.claude/agents/sdlc-reviewer.md`, `.claude/agents/sdlc-integrator.md`, and `postMerge` in
    `scripts/git_hooks.mjs`.

Two conclusions follow:

- **The facts for a dependency are already on the machine.** A dependency on another repository's work
  item is satisfied by a fact the other repository already commits locally. No message has to be sent
  for the fact to exist; it only has to be read or announced.
- **Two pieces are missing.** Only validation reads another repository's records today, not dispatch.
  Nothing can hold new work for a whole repository.

## Options

Each option is described the same way:

- how the dependent repository learns of the change;
- whether its communication is transient;
- what it needs that the tooling lacks today;
- its pros and cons.

All three options assume that the dependent and the dependency repository are checked out on the same
machine and registered by `install.mjs`.

### Option A: dispatchers read other repositories' work items on an interval

The dispatch classification of the dependent repository understands global work-item references. On
every classification, it reads the referenced `work-item.json` from the primary branch of the registered
checkout of the other repository. This is the option the request names.

**How the repository learns of the change.**

- The dependent repository's own watch reads the change: `sdlc-dispatch-watch.mjs`, which already
  classifies every 60 seconds.
- For each `dependsOn` entry that names another repository, and for each repository-wide hold (F-1), the
  classification looks up the checkout through the `repositories` registry. It then reads
  `.docs/work-items/<WI>/work-item.json` from that checkout's `master` (otherwise `main`) with local Git
  reads.
- When the status read there becomes `complete`, the held items return to `implement` or `plan`. The
  `start` list then changes, and the watch prints a line.
- The Monitor turns that line into a wake-up of the entry session. That wake-up is the push notification
  the request asks for: the session does not check anything, it is woken.

**Transient or durable.** Transient. Nothing is sent or stored for the notification. Each tick derives the
state again from the dependency's committed record, and the watch keeps its last signature only in
memory. If the dependent's dispatcher is not running when the merge lands, its first classification after
the next launch reads the same `complete` status, so nothing is lost.

**What it needs that the tooling lacks today.**

- A reader for other repositories' records through the registry, without fetching, inside dispatch.
  The reader exists for validation (**Today**, fact 2). Using it in `work-item next` and both dispatch
  classifiers is **Planned (WI-0152)**. WI-0152 also stops building a path from a global reference
  (fact 4).
- A repository-wide hold in the orchestrator state, which the classification honors and the watch
  reports: **New (F-1 to F-3)**.
- The entry agent's instructions for placing and releasing a hold: **New (F-4)**.

**Pros.**

- It reuses the polling, Monitor, and wake-on-change design the dispatcher already has (fact 7). It adds
  one more input to the classification, not a new channel.
- It needs no cooperation from the dependency repository and no knowledge there of who depends on it.
  WI-0171's reverse map deliberately records no dependents in other repositories.
- It writes nothing into another repository, and needs no write inside another repository's Git
  directory. The agent guard refuses such writes (`checkWrite`).
- It is self-healing. A missed tick, a restarted dispatcher, or a hold placed after the merge all resolve
  on the next classification.
- The reader exists (WI-0151), and WI-0152 already plans to use it in dispatch. The repository-wide hold
  can follow the integration hold that exists (fact 9).

**Cons.**

- Latency is up to one watch interval after the merge: 60 seconds by default, and at least 10.
- Each tick runs a few more Git processes per dependency repository. WI-0152 requires the number of Git
  processes per repository not to grow with the number of records read.
- It sees only what the registered checkout's local primary branch shows. If the dependency is merged on
  another machine and only pushed, the dependent waits until someone updates that checkout. No fetch is
  planned: WI-0151 and WI-0152 forbid network access.
- Both repositories must be registered on the same machine.

### Option B: the dependency repository pushes a notification to its dependents

After a work item lands, the dependency repository tells each dependent repository directly.

**How the repository learns of the change.**

1. A new step after the merge runs in the dependency repository. It could be in the integrator of `lib`,
   or in its `post-merge` hook.
2. That step finds every registered repository that waits for the merged work item.
3. For each one, it touches a wake-up file in that repository's `<git-common-dir>/sdlc-orchestrator/`.
   The file carries no status: it only says "classify again now".
4. The dependent's watch notices the file with `fs.watch` and classifies at once, instead of waiting for
   its next tick. It reads the dependency's status itself, with option A's reader, and prints a line
   when the classification changed.

**Transient or durable.** Transient. The wake-up file is never committed and carries no state. The
watch removes it when it wakes, and a second wake-up before then is the same file. A wake-up that is
lost or never written costs only latency: the next tick reads the same status. A variant that puts the
status itself in a queued message is durable, and is ruled out below.

**What it needs that the tooling lacks today.**

- A way for the dependency repository to find its dependents in other repositories. None exists:
  - WI-0171 (planned) records only dependents in the same repository.
  - A request holds no origin until WI-0150 (planned) adds `fromRepository`.
  - Finding the dependents would mean reading every registered repository's `dependsOn` entries and
    holds after each merge.
- A wake-up file, and a file-system watch for it in the dependent's watch.
- A step in the integrator or the `post-merge` hook that writes into another repository's Git directory.
  The agent guard refuses an agent's direct write inside any Git directory (`checkWrite` in
  `.claude/hooks/sdlc-agent-guard.mjs`, **Today**). The step would therefore need a state-script
  command run for the other repository, and no agent definition does that today.
- The same reader and repository-wide hold as option A. A wake-up cannot be the source of truth:
  - A hold placed after the merge gets no wake-up.
  - A wake-up can fail to be written.

  So the receiver still reads the dependency's record at startup and on its interval, which is option
  A.

**Pros.**

- Lowest latency: the dependent classifies again right after the merge.
- The watch interval could be longer, because the wake-up covers the usual case.

**Cons.**

- It needs everything option A needs, because a receiver that starts late must read the state anyway,
  plus a discovery step, a wake-up file, and writes across repositories.
- The sender must know its receivers, which the request does not ask for and WI-0171 excludes.
- A hook-based sender also runs for merges made by people, not only by the integrator. A sender inside
  the integrator misses merges made by hand.

### Option C: the dependent watches the other repository's primary-branch ref for changes

The dependent's watch subscribes to file-system events on the dependency repository's ref storage, and
classifies again when a ref changes.

**How the repository learns of the change.**

- The dependent's watch uses `fs.watch` (inotify on Linux) on the other repository's
  `<git-common-dir>/refs/heads/` and `packed-refs`.
- When the primary branch moves, the watch classifies again at once, using option A's reader, and
  prints a line if the classification changed.

**Transient or durable.** Transient. The events exist only in memory while the watch runs. Nothing is
written, and a missed event is covered by a full read.

**What it needs that the tooling lacks today.**

- Everything option A needs, because the event only says "something changed" and the reader still
  decides what.
- A file-system watcher for each registered dependency repository.
- Handling for ref transactions, which replace files rather than edit them, for packed refs, and for the
  reftable backend, which stores refs in another layout.
- A periodic fallback for platforms or file systems where events are unreliable, such as WSL paths on
  Windows drives.

**Pros.**

- Near-immediate reaction to a merge, without writing into another repository.
- The dependency repository needs no change.

**Cons.**

- It is option A plus platform-dependent machinery, and it still needs the interval as a fallback.
- It depends on Git's internal ref storage layout, which Git does not promise to keep.
- It holds open watchers on other repositories for the life of the session.

### Ruled out

These channels were considered and not compared further, because they are durable or not local:

- **Committing notification records into the dependent repository**, or into a shared repository. These
  are durable and noisy, the request says durable communication is not needed, and they need commits in
  another repository.
- **A queue of status messages** in the dependent's Git directory: the stateful variant of option B. The
  queue is the durable state itself, so a lost, duplicated, or out-of-order message gives a wrong status
  unless the receiver reads the record anyway.
- **Forge notifications**, such as webhooks, Actions, or issue mentions. They need a hosted remote, a
  network, and credentials, and they leave durable provider state.
- **Polling remotes** with `git fetch` or `git ls-remote`. These need the network, which WI-0151 and
  WI-0152 exclude for dependency reads.

## Recommendation

**Recommended: option A, dispatchers that understand global work-item references and read other
repositories' work-item records on an interval, together with a repository-wide hold.**

The reasons follow.

1. **It is a push notification to the place that matters.** The dispatcher session is woken by a Monitor
   line when waiting work becomes startable. No agent and no person has to remember to check the other
   repository. The checking runs in the watch's Node process (fact 7), not in a model turn.
2. **It is transient, as asked.** It derives state again from records that both repositories already
   commit. It stores nothing for the notification, and it survives restarts and missed ticks without a
   queue.
3. **It costs the least beyond work that is already planned.**
   - Reading other repositories' records through the registry exists (WI-0151), and WI-0152 plans it
     for dispatch.
   - The new work is the hold (F-1 to F-4), which every option needs anyway because `dependsOn` cannot
     hold a whole repository.
   - Options B and C would each add machinery on top of the same reader.
4. **It keeps repository boundaries.** No agent writes into another repository, and the dependency
   repository needs no knowledge of its dependents.

**How it makes dispatching more efficient.**

- **No wasted starts.** While a dependency is open, the classification lists the held items as
  `blocked`, so no agent is started on work that must wait. That frees implementer and planner caps for
  work in flight.
- **No forgotten waits.** Today a global `dependsOn` entry blocks its item forever (fact 4), and someone
  has to notice the merge and edit the record. With option A, the item unblocks by itself within one
  watch interval of the merge.
- **No polling in the model.** The session sleeps until the watch prints a line. Neither the cron safety
  net (every 15 minutes) nor an agent has to look at the other repository.
- **Less rework.** Holding new work while a critical fix is pending means fewer work items that start on
  the broken library and have to be redone after the fix lands.

Options B and C mainly reduce latency below the watch interval. They stay possible later as an extra
wake-up on top of option A's reader, if a 10 to 60 second delay ever proves too slow. They are not part
of this plan.

## The plan

### Prerequisites already filed

Each of these is an existing work item. This plan does not change them.

- **WI-0151** (complete, on the primary branch): `ForeignWorkItemReader` resolves foreign `dependsOn`
  entries in `work-item validate` through the `repositories` registry. It reads the other checkout's
  primary branch without fetching (fact 2).
- **WI-0152** (not landed): `work-item next` and both dispatch classifiers evaluate foreign `dependsOn`
  entries on the other repository's primary branch.
  - They classify an item `blocked` with a reason for each blocking entry.
  - They never build a path from a global reference.
  - They read each foreign repository with a number of Git processes that does not grow with the number
    of records.

  This is option A for single work items.
- **WI-0185** (planned): `repositoryIdentifier` must ignore an inherited `GIT_DIR`, so that a foreign
  entry is not left pending in the hooks of a linked worktree.
- **WI-0186** (request only): the foreign reader must not fetch objects lazily in a partial clone.
- **WI-0153** (planned): agent definitions and SKILL.md describe dependencies on other repositories'
  work items.

### New follow-up changes

The plan only names these. None is filed by this work item.

- **F-1. A repository-wide hold in the orchestrator state.**
  - New commands in `sdlc-orchestrator-state.mjs`:
    - `hold --until-repository <registered name> --until-work-item <ID> --by <agent|user> --reason <text>`
      writes `<git-common-dir>/sdlc-orchestrator/holds/<key>.json` and logs a `hold-placed` event.
    - `hold-release --hold <key> --by <agent|user>` removes the hold and logs `hold-released`.
    - `status` lists the holds.
  - The target is stored as a global work-item reference, with the repository ID computed from the
    registered checkout as `repositoryIdentifier` computes it. The hold therefore works for a request-only
    item, for which no command prints a global reference today (fact 12).
  - A target that is not a registered repository is refused when the hold is placed.
  - The hold is never committed: it is transient runtime state, like claims and flags.
- **F-2. The classification honors holds.**
  - `classify` in `sdlc-dispatch-preview.mjs`, and `work-item dispatch` while it exists, read each hold's
    target with the foreign reading that WI-0152 adds to them. That reading follows the rules of
    `ForeignWorkItemReader` (fact 2).
  - The hold step sits beside `holdIntegrationsWhilePrimaryFails` (fact 9), which already holds one
    stage for a whole repository based on runtime state.
  - While the target is not `complete` on its repository's primary branch, every item that would be
    `plan` or `implement` is listed `blocked`, with a reason naming the hold, its target, and the
    target's status. Request-only, missing, and unavailable targets count as not complete.
  - Work in flight (`plan-revise`, `strategy-review`, `plan-integrate`, `resume`, `rework`, `review`,
    `scope-request-review`, `integrate`) continues, so the work already started can finish.
  - The report gains a `holds` array, with each hold's key, target, status read, and whether it is
    satisfied.
  - A satisfied hold holds nothing, even before it is released. The classification stays read-only.
  - No fetch, and no network.
- **F-3. The watch reports a satisfied hold.**
  - `actionableSignature` in `sdlc-dispatch-watch.mjs` includes each hold's satisfied state. Its line
    gains `holdsSatisfied` with the keys and targets of the satisfied holds.
  - A line is therefore printed when the dependency lands, even if the caps keep the `start` list
    unchanged.
- **F-4. The entry agent places and releases holds.** In `.claude/agents/sdlc-claude-entry.md`:
  - When the user asks, the entry session places a hold with `hold`. This is a state-script command,
    which its guard allows.
  - On a line with `holdsSatisfied`, it runs `hold-release` for each hold and tells the user which
    dependency landed. It then runs its dispatch cycle as usual.
  - It never places a hold on its own initiative: like a stage, a hold is something the user or a
    classification decides.
- **F-5. Documentation.** SKILL.md describes holds, their stages, their release, and the requirement that
  both repositories are registered on the same machine.

F-1 to F-3 can be one work item that depends on WI-0152. F-4 and F-5 can be a second one that depends on
the first.

## Walkthrough: waiting for a critical bugfix

The setup:

- `app` uses `lib`.
- An urgent bug in `lib` breaks `app`.
- Both repositories are checked out on the same machine and registered by `install.mjs`.
- Each has its own dispatcher session (`node <sdlc>/scripts/launch.mjs`).

| Step | Who or what acts | Command, record, or event | Status |
| --- | --- | --- | --- |
| 1. File the fix in `lib` | The user, or an agent whose guard role allows `work-item new` (fact 11); not the entry session | `sdlc --repository lib work-item new --title "BUG: ..." --request ./bug.md --priority urgent --json` commits `lib/.docs/work-items/WI-0042/work-item-request.md` on `lib`'s `master` as `WI-0042: request: BUG: ...`; the report gives `workItemId: WI-0042` | **Today** (fact 11) |
| 2. Stop new work in `app` | The user asks `app`'s entry session, which runs the state script | `sdlc-orchestrator-state.mjs hold --until-repository lib --until-work-item WI-0042 --by user --reason "wait for the lib bugfix"` writes `app`'s `sdlc-orchestrator/holds/<key>.json` with the target `sdlc://repo/<lib-id>/WI-0042#work-item.json%23work-item/WI-0042` and logs `hold-placed` | **New (F-1, F-4)**. Nothing holds new work for a whole repository today (fact 9). |
| 3. `app` holds while `lib` works | `app`'s watch, on each tick (60 s by default), runs the classification | It reads `lib`'s `.docs/work-items/WI-0042/work-item.json` on `lib`'s `master` through the registry. While WI-0042 is request-only or not `complete`, `app`'s `plan` and `implement` items are listed `blocked` with the hold as reason; in-flight work continues | The reader is **Today** for validation (fact 2) and **Planned (WI-0152)** for the classification; the hold is **New (F-2)** |
| 4. `lib` fixes the bug | `lib`'s dispatcher and agents: planner, strategy reviewer, integrator (plan-integrate), implementer, reviewer, integrator (integrate) | WI-0042 is qualified, implemented, and reviewed. The reviewer sets it `complete` on its context branch, and the integrator runs `git merge --no-ff` into `lib`'s `master` in `lib`'s main checkout | **Today** (fact 13). Its `urgent` priority puts it ahead of lower-priority items in `lib`'s start list |
| 5. `app` is notified | `app`'s watch, on its next tick after the merge | The classification reads WI-0042 as `complete` on `lib`'s `master`. The hold is satisfied, the held items return to `plan` or `implement`, and the signature changes. The watch prints `{"event":"dispatch-changed", ..., "holdsSatisfied":[...]}` and the Monitor wakes `app`'s entry session | **Today** for the watch, the Monitor, and wake-on-change (fact 7); **New (F-3)** for the hold in the signature and the line |
| 6. `app` resumes | `app`'s entry session | `hold-release --hold <key>` logs `hold-released`. The session tells the user that `lib` WI-0042 landed, runs a dispatch cycle, and starts the agents in `start` | **New (F-4)** for the release; **Today** for the dispatch cycle |

No step needs an agent to remember to check `lib`:

- Steps 3 and 5 run in `app`'s watch process on every tick.
- Step 5 wakes the session.

If `app`'s dispatcher is not running when WI-0042 lands, `app`'s first classification after the next
launch reads the same `complete` status, and the hold holds nothing.

A work item of `app` that itself needs the fix, not just the whole repository, can also declare
`sdlc://repo/<lib-id>/WI-0042#work-item.json%23work-item/WI-0042` in its `dependsOn`:

- **Today**, that entry keeps the item `blocked` forever (fact 4).
- With **WI-0152**, it unblocks in the same tick as the hold.
- **Today**, `work-item validate` fails on the entry while WI-0042 is request-only (fact 2), and the
  pre-commit hook runs that validation for every staged work item. So in general the entry can be
  committed only after WI-0042 is qualified in `lib`. WI-0185 (planned) records one exception: in the
  hook of a linked worktree, an inherited `GIT_DIR` leaves the entry `pending` instead. Until WI-0042 is
  qualified, the repository-wide hold is the dependable way to wait for it.

### Limits of the walkthrough

- `lib`'s merge must reach the `master` of the checkout that `app`'s registry names. If `lib` is merged in
  another clone, that checkout has to be updated by hand. The plan does not fetch.
- If `lib` has no origin, its repository ID is `local/lib`, which depends on the directory name. Two
  repositories with the same directory name share one registry entry, and the last one installed wins
  (`install.mjs`).
