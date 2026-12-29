#!/usr/bin/env node
// Reads and changes the orchestrator's runtime state in a repository's Git common directory.
// Agents and the dispatcher use this instead of mkdir/rm, so every state change is atomic, logged and
// written the same way. It never touches a working tree, an index or a ref, except `land-plan`, which merges
// an accepted planning branch into the primary branch in the main checkout and removes the planning worktree
// and branch.
//
// Usage: node <sdlc>/.claude/scripts/sdlc-orchestrator-state.mjs <command> [--repository <path>] [options]
//
//   config [--work-item <ID>] [--key <name>]   Print the effective configuration (or one top-level key; a
//                                         string value is printed as it is, without JSON quotes). With
//                                         --work-item, the configuration recorded in that work item's claim,
//                                         so a running agent keeps the values it was started with; without a
//                                         claim that recorded one, the current configuration. A change of the
//                                         configuration file applies at the next dispatch classification.
//   gates [--work-item <ID>]              Print the gate commands, one per line, in order; --work-item as
//                                         for config.
//   gate-run --work-item <ID|steward> --agent <name> --command <command line> [--command <command line> ...]
//            Run one gate (or any other full-suite run) through the shell, in the current directory, once
//            fewer than `gateConcurrency` gate runs execute across all worktrees of the repository; until
//            then it waits for a turn. The command's output and exit code pass through unchanged (128 plus
//            the signal number when a signal ended it); gate-run adds no output of its own, never retries,
//            and logs a `gate-start` event before it waits and a `gate-end` event when the command ends.
//            A turn is held only while its gate-run process is alive, so a killed run frees it.
//            With several `--command` options (WI-0351) it is one sequence under one turn: it waits once, runs the
//            commands in the order given, holds the turn from the first to the last one it runs, stops at the first
//            command that ends with a status other than 0 and exits with that status, and exits 0 when every command
//            exited 0. A signal it receives while a command runs also ends the sequence: no later command starts, and it
//            exits with 128 plus the signal number when the command it was running exited 0 and commands were left. An
//            empty `--command` is refused before anything starts. Each started command has its own `gate-start` and
//            `gate-end` event (`runMs`, `exitCode`), all with one run id; the first `gate-start` is logged before the
//            wait and each later one when its command starts; `waitMs` is the wait on the first command and 0 on the
//            later ones; a `gate-end` after which a further command starts carries `continues: true`, and the last one of
//            a sequence that a signal stopped after a command that exited 0 carries `invocationExitCode`.
//            The integrator's next free turn (WI-0351): a waiting run of the work item that the owner record of a held
//            integrator lock (of any merge target) names is ahead of every waiting run of another work item, a waiting
//            load-run included, whenever it started waiting. It still starts only when fewer than `gateConcurrency` gate
//            runs execute and no load-run of another work item runs its command. A lock that names no work item, as the
//            merge train's, gives no run a place; while the process of an earlier version of this script waits or runs,
//            every run keeps the order in which the runs started waiting.
//            A record validation (WI-0352) takes no turn: it starts its command at once, waits for no other run, is
//            counted by none and holds none back, and both of its events carry `turn: false` (the events of a run that
//            takes a turn have no `turn` property). No option says so; gate-run knows it from the command line alone, which
//            holds only words separated by spaces, of the ASCII letters and digits and `_ - . / : = @ , +`, and is
//            `<sdlc> work-item validate`, `<sdlc> task validate`, `<sdlc> work-item trace` or `node <state script> validate`,
//            each with any further words. <sdlc> is `sdlc`, `node <path>`, or a path that holds a `/`, no `=` and no `..`
//            segment, and may be followed by `--repository <name>`; the path is the `bin/cli.js`, and <state script> the
//            `.claude/scripts/sdlc-orchestrator-state.mjs`, of an sdlc package directory (a directory whose package.json has
//            the name of this installation's), resolved from the current directory; a path after `node` does not begin with
//            `-`. A command that `gates --work-item <ID>` prints (compared word by word) and every other command line, so
//            every test runner and the schema gate, take a turn. Only an invocation with one `--command` can be a record
//            validation: a sequence always takes a turn.
//            SIGINT, SIGTERM and SIGHUP that gate-run receives while the command runs are delivered to every
//            process of the command (the shell and all its descendants, found with `ps` when the signal
//            arrives), not only to the shell: dash does not exec the last command of `sh -c`, so the gate
//            is a grandchild of gate-run. The command stays in gate-run's process group.
//            While the latest `prepare-worktree` run of the worktree it is started in failed (WI-0318), it runs no gate:
//            it logs no event, takes no turn, starts no command, prints one line that names the failed preparation command
//            and its exit status, and exits 1. A worktree in which `prepare-worktree` never ran runs its gate as before;
//            gate-run never runs a preparation command.
//   load-run --work-item <ID> --agent <name> --command <command line>
//            Run a command that loads the host on purpose (test processes started side by side, or test runs
//            started so that they overlap) as gate-run runs one: once, through the shell, in the current
//            directory, with its output and exit code passed through unchanged, no output of its own, no retry,
//            and the same forwarding of SIGINT, SIGTERM and SIGHUP. It takes its place in the queue of the gate
//            turns, and starts its command only when no gate run of another work item (gate-run,
//            primary-gates, primary-gates-rerun, primary-gates-verify and its probes) is ahead of it in that
//            queue; the gate runs of other work items that start waiting after it wait for its command to end,
//            so it is not passed while it waits. Gate runs of its own work item are not held back by it, and it
//            takes no part in `gateConcurrency`. A load-run whose process has ended in any way holds nothing
//            back. It logs a `load-start` event before it waits and a `load-end` event (with waitMs, runMs and
//            exitCode) when the command ends, each with the run id, work item, agent and command, and no gate
//            event. A missing --agent or --command, or a --work-item that is not a work-item identifier
//            (`steward` included), exits 1 before anything starts or is logged. No limit applies to the
//            processes its command starts.
//   prepare-worktree --work-item <ID>
//            Prepare the worktree it is started in for the gates (WI-0318). Run it in the root of the context worktree of
//            the started work item <ID> (the worktree, or a directory below it, that has the context branch checked out
//            that work-item.json of <ID> on the primary branch names), as soon as the worktree exists. It runs the commands
//            of `worktreePreparation` of the work item's configuration (the one `config --work-item <ID>` prints) in order,
//            each through the shell with the worktree's root as its working directory, their output on standard error, and
//            logs one `worktree-prepare` event (`workItemId`, `worktree`, `commands`: `{ command, exitCode, durationMs }` of
//            each command it started). It prepares once per worktree: the record that every command exited 0 lives in the
//            worktree's own Git directory (`sdlc-worktree-preparation.json`), so a prepared worktree starts no command,
//            logs no event and exits 0, and a worktree added again after its removal is prepared again. With
//            `worktreePreparation` `[]` it starts nothing, logs nothing and marks nothing. A command that exits with a
//            status other than 0 ends the preparation: no later command starts, it prints one line that names the command
//            and its exit status, records the failure, logs the event and exits 3; the next run starts again, and every run
//            that exits 0 removes a recorded failure. Any other worktree, a planning worktree or the main checkout
//            included, starts no command, logs no event and exits 1 with one line naming the branch checked out there.
//            It creates no file, directory or link in a working tree itself, and links no other checkout's packages.
//            While the latest preparation of a worktree failed, `gate-run` started in it runs no gate (see gate-run).
//   gate-wait --work-item <ID> --agent <name> [--timeout <seconds>]
//            Read-only (WI-0325): wait until no gate run of that agent for that work item is waiting for a turn or
//            running, so an agent whose `gate-run` call its session moved to the background knows when the run has
//            ended. It decides from the `gate-start` and `gate-end` events and the turn files of gate-run alone, never
//            from process names or from the output of a gate, takes no turn and logs no event. Runs of other agents
//            or work items are ignored. --timeout is an integer of at least 1 (default 90, below the time a tool call
//            may stay in the foreground). It prints one JSON object { workItemId, agent, timeoutSeconds, runs }, each
//            run { runId, command, state, exitCode, waitMs, runMs }. Exit 0 when no run is in progress: runs holds the
//            runs that ended since the command started, in the order of their gate-start events, or, when none did, the
//            run that ended last, by the order of the gate-end events (state `ended`, with the exit code, wait and run
//            time of its gate-end event; a run whose gate-run process is gone without a gate-end event is
//            `ended-without-result` with null for the three, and counts as ended where its gate-start event stands).
//            A sequence of commands (WI-0351) is one run, ended by the `gate-end` event without `continues`: its
//            command, exit code and run time are those of that event (the exit code is `invocationExitCode` when the
//            event carries it) and its wait that of the first `gate-end`.
//            Exit 4 at the bound with a run still in progress: runs holds each such run with state `waiting` or
//            `running` and null for the three, and the caller calls gate-wait again. Exit 1 for a bad option.
//   status                                Print the entry session, claims, locks and per-item state.
//
//   claim   --work-item <ID|steward|stability-improver> --stage <stage> --agent <name> [--round <n>]
//           The claim records the effective configuration in force, for config and gates --work-item. It is refused
//           (exit 2, `lock: branch` and the holder as heldBy, no claim left) while the work item's branch lock is held:
//           it writes its claim, then checks the lock and removes the claim it wrote when the lock is held, while the
//           branch refresher takes the lock, then checks the claims, so the two cannot both proceed.
//   release --work-item <ID|steward|stability-improver>
//   release-ended                         Release every claim whose entry session has ended (isStale in
//                                         sdlc-orchestrator-lib.mjs), without asking: its agents cannot still be
//                                         running. Logs one release-ended event per claim (work item, stage,
//                                         agent, ended session) and prints { released: [claims] }. Claims of
//                                         the running session, locks and item state are left as they are.
//   release-stale-integrator-locks        With the orchestrator setting `staleLock` `release-integrator-when-clean` (WI-0324),
//                                         release without asking every integrator lock whose holder is gone, by the two
//                                         conditions the classification reports it stale by (it was taken in an entry
//                                         session that has ended, or the running entry session has no live integrator claim
//                                         for the lock's merge target), when the main checkout has the merge target
//                                         checked out, has no merge, rebase or cherry-pick in progress and has no tracked
//                                         file with an uncommitted change (mainCheckoutFindings in sdlc-orchestrator-lib.mjs).
//                                         An integrator lock held by the merge train, and the main-checkout, steward and
//                                         branch locks, are never released. Logs one stale-lock-released event per lock
//                                         (lock, target, heldBy { owner, workItemId, entryPid }, condition `entry-session-ended`
//                                         or `no-integrator-claim`) and prints { released: [entries] }; with `needs-user`,
//                                         the default, it releases nothing and prints { released: [] }. It starts and repairs
//                                         nothing and writes no claim, item state, flag or ref. Run by the dispatcher first
//                                         in every dispatch cycle.
//   lock    --name <integrator|main-checkout|steward|branch> --owner <agent> [--work-item <ID>] [--target <branch>]
//           [--pid <pid>]
//   unlock  --name <integrator|main-checkout|steward|branch> --owner <agent> [--work-item <ID>] [--target <branch>]
//           [--override <reason>]
//           The branch lock (WI-0275) is one lock per work item's context branch, held by the branch refresher while it
//           rebases and tests the branch: --work-item is required for it (exit 1 without it, nothing taken), and so is
//           it for unlock. --pid <pid> (an integer of at least 1) records `pid` in the lock's owner record, so the
//           classification can tell a holder that is gone: a branch lock whose pid process is dead, or that was taken
//           in an entry session that has ended, is a stale-lock attention entry. The classification lists a
//           work item whose branch lock is held `in-progress`, naming the holder; `status` does not list branch locks.
//           The integrator and main-checkout locks are directories of the repository's Git common directory. The
//           steward lock is one lock across every repository, whatever sdlc root the scripts run from: the directory
//           `<sdlc home>/steward/sdlc-steward.lock/` (<sdlc home> is SDLC_HOME when set and not empty, otherwise
//           ~/.sdlc).
//           The integrator lock is one lock per merge target: --target <branch> (integrator only) names the merge
//           target, and without it the lock is the primary branch's (master when it exists, otherwise main), the
//           `sdlc-integrator.lock` directory of the Git common directory. lock exits 2 with acquired: false and
//           the holder's owner record when that target's lock is held.
//           `status` reports locks.integrator as an object from each merge target whose lock is held to its owner.
//           unlock releases a lock you hold, that target's lock only: --owner and --work-item as given to `lock`
//           (the work item is compared when the lock records one). A lock held by someone else is left in place:
//           prints released false and the holder as heldBy, exits 2, and logs unlock-refused. A free lock prints
//           released false. --override <reason> releases the lock whoever holds it and logs the former holder
//           and the reason; it is the user's release of a stale lock, which only the dispatcher runs.
//
//   planning --work-item <ID> --status <drafting|upgrade-requested|revise-requested|findings-declined>
//            [--tier <routine|moderate|high>] [--reason <text>] [--round <n>]
//            drafting clears an earlier request; upgrade-requested relaunches the planner on the upgrade
//            model; revise-requested sends an accepted plan back to the planner; findings-declined (with
//            --round and --reason) records that the planner declined strategy round <n>'s required findings
//            as out of proportion to the request, which sends the unchanged plan to plan-integrate.
//   overlap  --work-item <ID> [--primary <branch>]     ownedPaths overlap with plans merged since the
//                                                      planning branch was cut (advisory). Exit 3 when any.
//   land-plan --work-item <ID> --round <n> --commit <sha> [--trailer <text>] [--primary <branch>]
//            Land the accepted plan of the request-only work item <ID> in one run (WI-0202), as the integrator's
//            stage `plan-integrate` does. The trailer is the configured `commitTrailer` when that is not empty,
//            otherwise --trailer; with neither the command exits 1 before it takes or changes anything. It takes
//            the integrator lock of the merge target, the primary branch (`lock --name integrator --target
//            <primary>`; owner sdlc-integrator, work item <ID>), holds it until its last step has run and
//            releases it on every path out (`unlock` with the same target, owner and work item), and refuses
//            with exit 2 when the integrator lock, or the main-checkout lock, is held by someone else, with
//            nothing changed. Then the checks, each named,
//            stopping at the first that fails, with nothing merged or changed:
//              request-only      <ID> has work-item-request.md and no work-item.json on the primary branch;
//              strategy-review   the dispatch classification lists <ID> in stage plan-integrate with exactly this
//                                round and commit (the round record accepts the newest planning commit, or the
//                                planner declined that round with `planning --status findings-declined`);
//              planning-worktree the worktree that has <ID>-planning checked out exists and has a clean status;
//              planning-paths    the planning branch changes nothing outside .docs/work-items/<ID>/;
//              main-checkout     the main checkout is on the primary branch, with no staged change and no
//                                modified tracked file;
//              overlap           the advisory `overlap` check can be made (overlaps never fail it).
//            Then `git merge --no-ff <ID>-planning` in the main checkout, one -m per paragraph: the subject
//            `Merge branch '<ID>-planning'`, an `Overlaps:` paragraph when there are overlaps, a
//            `Declined findings:` paragraph (the round and the planner's reason) when the planner declined the
//            round, and the trailer. Hooks run; no --no-verify, no fast-forward, no rebase, no push, no tag. A
//            conflicting merge is aborted and reported as the failed step `merge`; nothing is cleaned up.
//            After a landed merge every step runs even when an earlier one fails, and the merge is never
//            reverted: `<sdlc>/bin/cli.js work-item validate --work-item <ID> --json` in the main checkout; when it is valid,
//            `work-item update-dependents` in the main checkout, and when .docs/work-item-dependents.json changed a commit
//            of only that file on the primary branch (`<ID>: chore(work-item): record dependents`, with the trailer; a
//            failed command or commit puts the file back as the merge left it); then `git worktree remove <planning worktree>` and `git branch -d <ID>-planning` (neither forced),
//            `git worktree prune`, the confirmation that the branch and the worktree are gone, and the clearing
//            of the planning state (`clear --key planning`). Prints one JSON report on standard output for every
//            outcome except a usage error: { workItemId, round, commit, primary, trailer, previousTip,
//            planningTip, mergeCommit (null when none landed), overlaps [{ workItemId, paths }], declined (the
//            reason, or null), validation (null, or { outcome, exitCode, findings }), dependents (null, or { outcome:
//            succeeded|failed|skipped, changed, commit, error? }), cleanup [{ step, outcome,
//            error? }] in step order (worktree-remove, branch-delete, worktree-prune, confirm,
//            clear-planning-state; empty when no merge landed), refusal (null, or { lock, holder }), failure
//            (null, or { phase: refusal|check|merge|validation|dependents|cleanup, name, message, findings? }) }. A refusal
//            or a failure also writes one line to standard error. Exit 0: landed and every step passed;
//            2: refused; 3: a failed check, a failed merge, or a failed step after the merge; 1: usage or state
//            error.
//   handoff  --work-item <ID> --reason <text>          Hand a branch to a fresh implementer; the brief is
//                                                      read from standard input.
//   refreshed --work-item <ID> [--primary <branch>]
//            Read-only (WI-0275): whether the `refresh` record of the branch refresher (sdlc-branch-refresher.mjs) covers
//            the work item's context branch as it is now. Exit 0 exactly when the record's outcome is `refreshed` with
//            every gate passed, its `tip` is the current tip of the context branch named by the work-item.json on the
//            primary branch, and its gate commands are, in order, the commands `gates --work-item <ID>` prints;
//            otherwise, also without a record or a branch, exit 3. Prints { workItemId, branch, tip, primaryBranch,
//            primaryTip, refresh, covers, onPrimary }: `refresh` is the record (null when none) and `onPrimary` says
//            whether the primary tip is an ancestor of the branch tip. Writes nothing, not even an event.
//   rebase-compare --old-base <commit> --accepted-tip <commit> --rebased-tip <commit> [--primary <branch>]
//            Read-only (WI-0328): compares the change of an accepted branch, `git diff -U0 <old base> <accepted tip>`, with the
//            change of the same branch after a rebase, `git diff -U0 <new base> <rebased tip>`, the new base being the merge
//            base of the rebased tip and the primary branch (--primary, otherwise master when it exists, else main), over every
//            file of either change, with the `index` lines, the context lines and the hunk headers (line numbers and section
//            heading) left out: the same files, the same hunks in the same order and the same removed and added lines.
//            Prints { outcome, oldBase, acceptedTip, rebasedTip, newBase, primaryBranch, files }; `outcome` is `identical`
//            (`files` empty, exit 0) or `different` (`files` names each file whose change differs, one present in only one of
//            the changes included, exit 1). A missing option, a commit that does not resolve, a primary branch that does not
//            exist, a rebased tip without a merge base, or a diff that Git cannot make, is one line on standard error and exit 1,
//            never `identical`. Writes nothing, not even an event. The text of the changes is all it judges.
//   flag     --work-item <ID|steward|stability-improver> --by <agent> --reason <text>
//            Send the item to needs-user. The pseudo work items `steward` and `stability-improver` accept it and
//            `clear` as `claim` and `release` do (WI-0175): the classification starts no steward or stability
//            improver while its flag is held, and lists a `flagged-agent` attention entry in its place.
//   hold     --work-item <ID> [--reason <text>]
//            Mark a work item the user handles by hand (WI-0178): the dispatch classification lists it
//            `blocked` ("held for manual handling", followed by ": <reason>" when one was given), whatever
//            stage it would otherwise be in, so no agent is started for it. A later hold replaces the reason.
//            It does not stop an agent that is already running. `clear --key hold` removes the mark.
//   wait-planning --work-item <ID> --on <ID> [--on <ID> ...] --by <agent> --reason <text>
//            Record that the request-only work item <ID> waits for the plans of the --on work items (WI-0233):
//            the classification holds it `blocked` ("waits for planning of <IDs>") while one of them has no
//            work-item.json on the primary branch, and returns it to `plan` once each has one, with nothing
//            written. A later call adds its work items to those already recorded, each once, in the order
//            recorded, and replaces `by` and `reason`. An --on value of another repository is its global work-item
//            reference sdlc://repo/<repository-id>/<WI>#work-item.json%23work-item/<WI> (WI-0384), held until that
//            work item has a work-item.json on its repository's primary branch; one to this repository is recorded
//            as the bare identifier. Every option is checked before anything is written: a missing option, a value
//            that is neither form, or an --on naming <ID> itself exits 1.
//   pause    --stage <stage|all> [--reason <text>]
//   resume   --stage <stage|all>
//            Pause or resume dispatching of one stage, or of all stages, on the user's instruction (WI-0231); only
//            the dispatcher runs them. <stage> is any stage a start entry of the classification can have: a start-order
//            stage of the classification's start order (`pausableStages()` of sdlc-dispatch-preview.mjs, which adds `steward` and `stability-improver`), or
//            `all`. pause records { stage, reason, at } (reason null when none is given; a pause of a name already
//            paused replaces its record) in sdlc-orchestrator/pauses.json of the Git common directory, so it outlasts
//            the dispatcher session, a relaunch and a compaction, and applies to this repository only; resume removes
//            the record of that name (and no other, `all` included; a name that is not paused is not an error). Each
//            logs a `pause` or `resume` event and prints the record written or removed (resume: { resumed, stage,
//            pause } with `pause` null when none was recorded). While a stage is paused the classification lists no
//            start entry for it, before the caps apply, and reports every pause in `pauses`; no item's stage, claim,
//            lock or state changes and no running agent is touched. A missing or unknown --stage exits 1 before
//            anything is written or logged.
//   Changes of item and pause state (WI-0345). Every command that changes an item state or the pause file reads,
//            decides and writes in one step under a lock of that work item (or of the pause file) across processes, so
//            changes made at once all survive, and a command that records or resolves an open record decides on the
//            state read in that step. A command waits for a lock a live process holds for 10 s; then it exits 1 with
//            one line on standard error that names the work item (or the pause file) and the holding process, the state
//            is not changed, no event is logged and the command can be run again. land-plan is the exception: it
//            clears the planning record after it merged the plan, so it reports the line as its failed cleanup step
//            clear-planning-state (exit 3, the merge stays), and the change is then made with
//            `clear --work-item <ID> --key planning`, not with another land-plan.
//   rereview --work-item <ID> --tip <sha> --by <agent> --file <path> [--file <path> ...]
//            Records a rebase of a reviewed branch onto the primary branch that stopped on a conflict, unless
//            `rebase-compare` reports the rebased change `identical` to the accepted change, which is merged without
//            a re-review: the files are those both the primary branch and the work item changed
//            and every file whose conflict was resolved. A rebase that finished without stopping on a
//            conflict is merged without one. Sends the item back to review until a review commit exists on
//            top of <sha>.
//   clear    --work-item <ID|steward|stability-improver> --key <planning|handoff|scope|rereview|needs-user|hold|all>
//            --key rereview keeps the tip of the request it removes as clearedReReview, never an open request:
//            the dispatch classification reads it to hold integrations until the re-reviewed item lands.
//            Once the work item is merged (its work-item.json committed on the primary branch is complete)
//            it keeps no tip and removes one kept earlier, so the state file goes when nothing else is recorded.
//
//   scope-request --work-item <ID> --task <taskUid> --path <p> [--path <p> ...] --reason <text> --by <agent>
//                 [--primary <branch>]
//            Ask to add paths to the ownedPaths of an implementation or rework task. Give every path the
//            work needs in one request. The deterministic checks run first (paths are repository-relative
//            files or directories, not already owned, not under a non-goal's forbiddenFileReads); any
//            failure refuses the whole request with exit 3. Paths that other planned or active work items
//            also own are recorded as overlaps for the reviewer. A path under a non-goal's
//            forbiddenFileWrites is not refused: it is recorded in `forbidden`, one { path, entry, nonGoal }
//            for each overlapped entry, for the scope-request reviewer to judge against that non-goal. The
//            request, a refusal and scope-check carry `forbidden` only when it is not empty. An open
//            request is refused with exit 2. An accepted request sends the item to scope-request-review.
//   scope-check   --work-item <ID> [--primary <branch>]               Re-run the deterministic checks of the open request.
//                                                  Exit 3 when any check fails.
//   scope-resolve --work-item <ID> --decision <approved|rejected> --by <agent> [--reason <text>]
//            Close the open request. approved returns the item to its implementer (stage resume);
//            rejected (reason required) sends it to needs-user.
//
//   amend-request --work-item <ID> --target <id> --text <wording> [--target <id> --text <wording> ...] --reason <text>
//                 [--conflicts-with <id> ...] --by <agent> [--primary <branch>]
//            Ask to amend the wording of a requirement or an acceptance criterion of the work item's work-item.json,
//            or of a test case of its test-strategy record, when the work cannot meet what it states and the paths a
//            scope request could add are not the problem. Give every amendment the work needs in one request, each
//            --target with its own --text, in the order to apply them. The --text of a requirement or a criterion
//            is its new description; the --text of a test case is a JSON object of the properties it replaces, each
//            top-level property replacing that property whole (without `id`: renaming a test case would remove it).
//            --conflicts-with, repeatable, names a requirement or acceptance criterion of another work item whose
//            work-item.json is on the primary branch, which the new wording is made to agree with: the reviewer
//            judges the request by the precedence rule and keeps the conflicting ids in the amendmentHistory
//            entries it appends; the open request records them in order (an empty list without the option) and
//            the amendment-review prompt names them in a `Conflicts with:` line. The deterministic checks run
//            first, against the context branch and the primary branch: each target must name a requirement, a
//            criterion or a test case of the work item, each wording must be able to replace it, each
//            --conflicts-with must name a requirement or criterion of another work item on the primary branch, and
//            any failure refuses the whole request with exit 3 and records nothing. Unequal --target and --text
//            counts exit 1. An open amendment request is refused with exit 2. An accepted request sends the item to
//            amendment-review, where sdlc-reviewer applies exactly the requested wording on the context branch or
//            asks the user. An amendment never removes a requirement or acceptance criterion taken from the request
//            and never adds work the request does not ask for.
//   amend-resolve --work-item <ID> --decision <approved|rejected> --by <agent> [--reason <text>]
//            Close the open amendment request. approved returns the item to its implementer (stage resume);
//            rejected (reason required: the question for the user) sends it to needs-user.
//
//   merge-as-is --work-item <ID> --review <path> --finding <id> [--finding <id> ...] --reason <text>
//               [--primary <branch>]
//            Record the user's decision to merge as it is a work item whose latest review record on its
//            context branch requests changes in the last round `reviewRounds` allows. Run only to carry out
//            an answer the user gave; the agent guard lets only the dispatcher run it. --review is the path of
//            that latest review record, --finding names findings of it that are `open` (every open `blocker`
//            and `required` one must be named), --reason is the user's reason. Records { workItemId,
//            decidedBy: "user", review, round, reviewBlob, reviewCommit, acceptedFindings, openFindings,
//            reason, at } as `mergeAsIs` in the item state and logs one event; the classification then lists
//            the item `integrate` while the record's committed content is the one decided on. Refuses
//            anything else with exit 1 and records nothing. Changes no file in a worktree, no index, no ref.
//
//   escalate --work-item <ID> --point <acceptance|planning|review|merge> --area <ESCALATION-n> [--area <ESCALATION-n> ...]
//            --by <agent> --reason <text>
//            Record that the work item touches the escalation areas of the repository guidelines (WI-0272) at one
//            of the four points an agent judges it: request acceptance (`acceptance`), planning (`planning`), review
//            (`review`) or before merge (`merge`). The agent runs it instead of passing its point and then stops.
//            Records { point, areas, by, reason, at } as the open `escalation` of the item state and logs one
//            `escalate` event; the dispatch classification then lists the work item `needs-user` with an `escalation`
//            property and starts no agent for it, while every other work item is dispatched as before. A missing or
//            invalid option (a point other than the four, no --area, an --area that is not ESCALATION-<n>, no --by or
//            --reason) exits 1 and records nothing; an escalation that is already open exits 2 and leaves it as it is.
//   escalation-decide --work-item <ID> --decision <approved|rejected> --by <who decided> --reason <text>
//            Record the user's decision on the open escalation of the work item. Run only to carry out an answer the
//            user gave; the agent guard lets only the dispatcher run it, with --by the name of the user. Removes the
//            open escalation, appends { workItemId, point, areas, escalatedBy, escalationReason, escalatedAt,
//            decision, decidedBy, reason, at } to `escalationDecisions` of the item state (kept for the agents and the
//            guard) and logs one `escalation-decide` event. An approval changes no stage: the work item is classified
//            as it would be without the escalation. A rejection also flags the item (`needsUser`), so that it stays
//            `needs-user` until `clear --key needs-user`. Without an open escalation, or with a missing or invalid
//            option, it exits 1 and records nothing.
//
//   primary-gates      [--primary <branch>]
//            Run every command `gates` prints, in order, on the tip of the primary branch (default: the
//            classification's primary branch), in a temporary detached checkout of that commit outside the
//            main checkout's working tree, and record { branch, commit, passed, gates: [{ command, passed,
//            exitCode, summary }], at } for that branch, with the end of a failing gate's output as its
//            summary. The checkout uses the node_modules of the repository it was run from (else of the main
//            checkout) when it has a package.json. While the recorded result names the current tip, no gate
//            runs and the recorded result is printed. Its gates run only while it holds one of the
//            `gateConcurrency` turns that gate-run takes, shared with every worktree of the repository; until
//            then it waits (a killed run frees its turn), and it refuses a `gateConcurrency` that is not an
//            integer of at least 1 as gate-run does, with exit 1 and nothing recorded. Exit 0 when every
//            gate passed, 3 when any failed, 1 when the gates cannot be run (no such branch, or the checkout
//            cannot be created or prepared), in which case nothing is recorded. It never changes a ref, the
//            main checkout, or a work item, and never fixes, reverts or skips anything.
//   primary-gates-rerun [--primary <branch>]
//            Run the gates as primary-gates does when no result is recorded for the tip, even when the
//            recorded result names the current tip, and replace that result: the same checkout, record, event,
//            output and exit status (0, 3, or 1 with the recorded result left as it was), and the same wait
//            for a gate-run turn. primary-gates itself keeps reusing a result recorded for the current tip.
//   primary-gates-show [--primary <branch>]
//            Read-only: print { branch, tip, current, result }: the current tip of the primary branch, the
//            recorded result for that branch (null when none), and whether it is for that tip. Runs no gate
//            and writes nothing, not even an event.
//   primary-gates-admit --work-item <ID> [--primary <branch>]
//            Record the user's decision that this work item, which fixes the failing gate, may be integrated
//            while the failing result recorded for the current tip of the branch holds every other
//            integration: { branch, commit, at } as primaryGatesAdmission in the item's state. The
//            classification then lists the item `integrate` with its ordinary integrator start entry if it
//            would be `integrate`, and only while that commit is the branch's tip and its result failed; the
//            integrator still runs every gate on the rebased branch and merges only when they pass. Exit 1,
//            writing nothing, when no failing result is recorded for the current tip.
//
//   primary-gates-verify [--primary <branch>]
//            Start a detached process, not an agent, that verifies the tip of the primary branch as it is now and
//            return at once: print { branch, commit, started, pid } and exit 0 without waiting for any gate, or exit
//            1 and start nothing, record nothing and run no gate when the branch does not exist. The process runs
//            every configured gate, in order, on that commit in a temporary detached checkout outside the main
//            checkout's working tree, prepared and run as `primary-gates` does and only while it holds one of the
//            `gateConcurrency` turns that gate-run takes, and records the result and the `primary-gates` event as
//            `primary-gates` does (it does not replace the record of a commit that contains the verified one). It
//            holds no agent, claim or stage. When a gate fails it sets the master-broken signal of the branch
//            (`master-broken/<branch>.json` in the orchestrator state): { branch, tip, gates, firstBadMerge,
//            lastGood, at } with the verified tip, the commands of the failing gates, and the first bad merge: the
//            earliest merge commit of the branch's first-parent history after `lastGood`, the last commit whose
//            recorded result passed, up to the tip, at which the gates fail, found by bisecting those merges with
//            probes that run the same gates in the same order in temporary checkouts, each within a turn, and
//            record no result; null when no passing result was recorded for an ancestor of the tip. While a signal
//            is set, a failing verification of a later tip updates its tip and gates, keeps its first bad merge and
//            runs the gates at that tip only; a failing verification of a tip that a recorded passing result
//            contains sets nothing. A passing result of any command (this one, primary-gates, primary-gates-rerun)
//            for the signal's tip or a commit that contains it removes the signal. The process logs a
//            `primary-gates-verify` event with phase `end` when it is done. It files no work item, writes no
//            request draft, and never changes a ref, the main checkout, or a work item.
//   primary-gates-check [--work-item <ID>] [--primary <branch>]
//            Read-only: print { branch, tip, signal, workItem, admitted }: the master-broken signal of the
//            branch (null when none is set) and, with --work-item, whether that work item was admitted with
//            primary-gates-admit for the branch and the signal's tip. Exit 3 when the signal is set and the work
//            item, when given, is not admitted for its tip, 0 otherwise, 1 when the branch does not exist. Writes
//            nothing, not even an event; the integrator and the implementer run it before they rebase onto or
//            merge into the primary branch.
//
//   validate --work-item <ID>
//            Run `<sdlc>/bin/cli.js work-item validate --work-item <ID> --json`, with <sdlc> the checkout these
//            scripts run from, in the repository root, and exit with its status; its standard output and
//            standard error are passed through unchanged. In the sdlc repository (the repository sharing the Git
//            common directory of the repository the setting `sdlcSourceRepository` names, such as a context
//            worktree of it; without the setting no repository is) the run validates against the
//            schemas/ of the repository root's own tree, not the checkout's: it gets an SDLC_CONFIG layer, a
//            temporary directory removed afterwards, whose config.json is the caller's SDLC_CONFIG layer (when
//            one is set) with schemaRegistryRoot set to the repository root. In any other repository the CLI
//            runs with the caller's environment and the installed CLI's schemas. Nothing is skipped or relaxed.
//   event --type <name> [--work-item <ID>] [--agent <name>] [--detail <text>]   Append to the event log.
//   request approve <key>
//   request reject <key> --reason <text>
//            Carry out the user's decision on a request draft (WI-0232): move
//            <main checkout>/.claude/.scratch/sdlc-work-item-new/requires-approval/<key>.md to accepted/ (where
//            sdlc-request-filer.mjs files it) or to rejected/, writing the reason to rejected/<key>.reason, with
//            one rename, and log a `request-approved` or `request-rejected` event. The key is the draft's file name
//            without .md (letters, digits, ".", "_" and "-", starting with a letter or digit). The directory moved
//            into is created when missing. A key that is not a plain file name, a missing draft, a draft already
//            in the target directory, or a reject without --reason exits 1 before anything is moved or written.
//            The dispatcher runs these only on the user's answer; the agent guard blocks them for every other agent.
//   filing-target [--repository <path>]
//            Print where this repository's sdlc request drafts go, as { schema, mode, sdlcSourceRepository,
//            draftDirectory } (schema sdlc-orchestrator-filing-target/v1), and write nothing: no file, no
//            directory, no event. With the user setting `sdlcSourceRepository` (an absolute path in a user layer of
//            the configuration, null by default; the one resolution function reads it at each call, so no session is
//            needed) mode is `source`, `sdlcSourceRepository` the real path of the main checkout of the repository
//            the setting names, and `draftDirectory` the `requires-approval/` directory of that checkout's request
//            queue, where agents queue sdlc drafts. Without it mode is `proposal-only`, `sdlcSourceRepository` null
//            and `draftDirectory` `<sdlc home>/repositories/<slug>-<id8>/drafts` of the repository the command runs
//            for (the directory of its per-user configuration file): the request filer does not file those drafts,
//            they wait for the user. A setting that is relative, empty, names a directory that does not exist or one
//            outside every Git repository exits 1 with one line on standard error naming `sdlcSourceRepository`
//            and nothing on standard output.
//   progress [--work-item <ID>] [--repeat <n>] [--stage-age <minutes>] [--event-gap <minutes>] [--json]
//            Read-only (WI-0349): report from the event log, the claims, the locks and Git what produced no progress,
//            and change nothing. The logic is in sdlc-orchestrator-progress.mjs. The commits of a work item are those
//            reachable from its context branch, its planning branch `<ID>-planning` or the primary branch whose
//            subject starts with `<ID>:`, and the merge commits of the primary branch that bring such commits in,
//            dated by author date. The kinds of finding:
//              runs-without-progress  at least --repeat (default 2) consecutive runs of one work item by the same agent
//                                     and stage, a run being a claim with the next release or release-ended event of
//                                     that work item, with no commit of the work item authored from the claim through
//                                     the release. The runs of `steward` and `stability-improver` are not counted.
//              repeated-rereviews     at least --repeat `rereview` events since the last review commit of a work item
//                                     that is not itself a re-review; a review commit changes `task.result` of its
//                                     review task record. It counts the reviews that followed and those of them that
//                                     added a finding.
//              stage-age              a work item the classification lists in a stage other than `other` whose newest
//                                     commit and newest event are both older than --stage-age (default 1440) minutes.
//                                     `stageEnteredAt` is "unknown": the log records no such time.
//              event-gap              more than --event-gap (default 3) minutes between two consecutive events of the
//                                     log, at least one of which is a release, release-ended or agent-finished event.
//                                     `agentEndedAt` is the earlier event's time when it is one of those, otherwise
//                                     "unknown"; `startAvailable` is "unknown": the log does not record it.
//              main-checkout          the main checkout does not have the primary branch checked out, or has tracked
//                                     files with staged or unstaged changes (the first 10 lines of `git status
//                                     --porcelain`), or a lock the classification reports as `stale-lock` is held.
//            Text, or with --json one document of schema sdlc-orchestrator-progress/v1 that states the thresholds used.
//            With --work-item only that work item's runs-without-progress, repeated-rereviews and stage-age findings.
//            Exit 0 without findings, 1 with any. A threshold that is not an integer of at least 1, a --work-item that
//            is malformed or names no work item of the primary branch, and an unknown option each exit 1 with one line
//            on standard error and nothing on standard output. It logs no event and writes no file.
//   usage [--transcripts <dir>]           Print one usage record per agent run the dispatcher started in this
//            repository (work item, task, stage, round, agent, model, start and end, duration, finished,
//            model turns, output and input tokens), built from the Claude Code subagent transcripts under
//            <dir>, and their sums per agent, stage and work item, with the tier of each work item's last
//            planning event in the event log. <dir> defaults to ~/.claude/projects/<the main working tree's
//            path with every character other than an ASCII letter or digit replaced by "-">. Read-only.
//   steward-baseline                      Record this repository's completed work items as already reviewed,
//                                         only if it has no steward state yet (used by scripts/launch.mjs).
//            For the sdlc repository (the repository sharing the Git common directory of the repository the
//            setting `sdlcSourceRepository` names), a missing state is carried over from the most recent version
//            of .docs/process-reviews/state.json committed in the history of that repository's HEAD, where that
//            state was kept before; only when that history has none is it built from the completed work items.
//   steward-reviewed --work-item <ID> [--work-item <ID> ...]
//            Add the work items a process review covered to this repository's steward state, keeping the
//            entries already there (used by the steward), and set `reviewedAt` in <sdlc home>/steward/state.json
//            to the time of the run when that file exists, whichever repository the review covered; it is
//            never created here for another repository. Every identifier is checked before anything is
//            written; the state must exist (steward-baseline creates it).
//            The steward state of the sdlc repository (the repository sharing the Git common directory of the
//            repository `sdlcSourceRepository` names; without the setting there is none) is
//            <sdlc home>/steward/state.json, { reviewedAt, covered }; any other repository's is
//            <git-common-dir>/sdlc-orchestrator/steward.json, { covered }. Both are outside every working
//            tree, and neither holds a repository path.
//   stability-baseline                    Record this repository's completed work items as covered by the
//                                         stability improver, only if it has no coverage record yet (used by
//                                         scripts/launch.mjs). Prints created: false and writes nothing otherwise.
//   stability-reviewed --covered <ID>[,<ID>...]   Add the work items the stability improver reviewed to its
//                                         coverage record and set reviewedAt. Every entry must be a work-item
//                                         identifier and the record must exist; otherwise nothing is written.
//
// Note: this script also moves request drafts (`request`), which live in the main checkout's working tree,
// under the Git-ignored .claude/.scratch/; it still never touches the index, a ref, or a tracked file, except
// for the merge and the removals of `land-plan`.
//
// Exit codes: 0 done; 1 usage or state error; 2 lock, claim, scope request or amendment request is held by someone else;
// 3 overlap found, scope or amendment request refused, a primary-branch gate failed, a refresh record does not cover its branch, a
// land-plan check, merge or later step failed, or a command of `prepare-worktree` failed.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  amendmentRequestCheck, classifyRepository, fallbackPrimaryBranch, pausableStages, planningOverlap, planningWaitEntry, planningWaitUnion, reviewLimitState, scopeRequestCheck,
} from './sdlc-dispatch-preview.mjs';
import { defaultTranscriptsDirectory, isDirectory, mainWorkingTree, planningTiers, runRecords, usageReport } from './sdlc-run-usage.mjs';
import { DEFAULT_THRESHOLDS, progressReport, progressText } from './sdlc-orchestrator-progress.mjs';
import {
  acquireLock, claimPath, COMMITTED_STEWARD_STATE_PATH, entryOwner, git, isAlive, isStale, itemStatePath, listClaims, loadConfig, LOCK_NAMES,
  lockOwner, logEvent, integratorLockName, integratorLocks, isSdlcRepository, mainCheckout, mainCheckoutFindings, MERGE_TRAIN_OWNER, masterBrokenPath, primaryGatesPassedPath, primaryGatesPath, readItemState, readJsonFile, readMasterBroken, readPrimaryGates,
  readPrimaryGatesPassed, readRefresh, readStabilityCoverage, refreshCoversTip, releaseLock, sessionConfiguration,
  filingTarget, readPauses, repositoryRoot, REQUEST_DRAFT_KEY, requestDraftDirectory, SDLC_ROOT, sdlcStewardStateFile, sourceRepository, stabilityCoveragePath, stateDirectory,
  stewardStateFile,
  KEEP_STATE, updateItemState, updatePauses, withCommonDirectoryMemo, writeJsonFile, writeStabilityCoverage,
} from './sdlc-orchestrator-lib.mjs';

const WORK_ITEM_ID = /^[A-Z]{1,10}-[0-9]+$/u;
const FILING_TARGET_SCHEMA = 'https://schemas.handschuh.dev/sdlc/orchestrator-filing-target/v1';
const PLANNING_STATUSES = ['drafting', 'upgrade-requested', 'revise-requested', 'findings-declined'];
const SCOPE_DECISIONS = ['approved', 'rejected'];
const ESCALATION_POINTS = ['acceptance', 'planning', 'review', 'merge'];
const ESCALATION_AREA = /^ESCALATION-[0-9]+$/u;
const REPEATABLE = new Set(['path', 'file']);
// Options that only some commands accept more than once; every other command keeps a single value.
const REPEATABLE_FOR = { 'amend-request': new Set([...REPEATABLE, 'target', 'text', 'conflicts-with']), 'steward-reviewed': new Set([...REPEATABLE, 'work-item']), 'wait-planning': new Set([...REPEATABLE, 'on']), 'gate-run': new Set([...REPEATABLE, 'command']), 'merge-as-is': new Set([...REPEATABLE, 'finding']), escalate: new Set([...REPEATABLE, 'area']) };
// Pseudo work items: agents that do not work on one work item, claimed under these names.
const PSEUDO_WORK_ITEMS = ['steward', 'stability-improver'];
// The options of `progress` that set a threshold, with the threshold each sets.
const PROGRESS_THRESHOLDS = { repeat: 'repeat', 'stage-age': 'stageAgeMinutes', 'event-gap': 'eventGapMinutes' };
// Every option of `progress` that takes a value; `--json` takes none, and any other option is refused.
const PROGRESS_OPTIONS = new Set(['repository', 'work-item', ...Object.keys(PROGRESS_THRESHOLDS)]);

class UsageError extends Error {}

function parse(argv, repeatable = REPEATABLE, flags = new Set(), allowed = undefined) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new UsageError(`unexpected argument "${token}"`);
    if (flags.has(token.slice(2))) {
      options[token.slice(2)] = true;
      continue;
    }
    // Checked before the name is stored: a Set holds no inherited name, and storing `--__proto__` would create no key.
    if (allowed !== undefined && !allowed.has(token.slice(2))) throw new UsageError(`unknown option ${token}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`option ${token} needs a value`);
    const name = token.slice(2);
    if (repeatable.has(name)) (options[name] ??= []).push(value);
    else options[name] = value;
    index += 1;
  }
  return options;
}

function required(options, name) {
  const value = options[name];
  if (value === undefined || value.length === 0) throw new UsageError(`missing --${name}`);
  return value;
}

function workItem(options, allowPseudo = false) {
  const id = required(options, 'work-item');
  if (!(WORK_ITEM_ID.test(id) || (allowPseudo && PSEUDO_WORK_ITEMS.includes(id)))) throw new UsageError(`"${id}" is not a work-item identifier`);
  return id;
}

/** The stage `pause` or `resume` names: a stage a start entry can have, or `all`; anything else is refused before any write. */
function pausableStage(options) {
  const stage = required(options, 'stage');
  if (stage !== 'all' && !pausableStages().includes(stage)) throw new UsageError(`--stage "${stage}" is not a stage a start entry can have; expected all or one of ${pausableStages().join(', ')}`);
  return stage;
}

/** The recorded pauses, refusing a pause file that cannot be read in full instead of overwriting it. */
function recordedPauses(root) {
  const { pauses, invalid } = readPauses(root);
  if (invalid !== undefined) throw new Error(`${invalid} is not a valid pause file; correct or remove it first`);
  return pauses;
}

function integer(options, name) {
  const value = Number(required(options, name));
  if (!Number.isInteger(value) || value < 1) throw new UsageError(`--${name} must be an integer of at least 1`);
  return value;
}

function stdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** The `covered` list of a steward state read from `file`; throws when the file holds none. */
function coveredList(file, state) {
  if (!Array.isArray(state?.covered)) throw new Error(`${file} holds no "covered" list of work items; correct or remove it`);
  return state.covered;
}

/**
 * The most recent version of the sdlc repository's former steward state file committed in the history of
 * the HEAD of `directory`, the directory `sdlcSourceRepository` names, or undefined when that history has none with
 * a `covered` list. The walk lists
 * every commit that touched the path, newest first, including those on the side of a merge that deleted
 * it, and takes the first in which the file exists: the deleting commit and the merge that landed it hold
 * no file, so the version before the deletion is found.
 */
function committedStewardState(directory) {
  const commits = git(directory, ['log', '--full-history', '--format=%H', 'HEAD', '--', COMMITTED_STEWARD_STATE_PATH])?.split('\n').filter(Boolean) ?? [];
  for (const commit of commits) {
    const text = git(directory, ['show', `${commit}:${COMMITTED_STEWARD_STATE_PATH}`]);
    if (text === undefined) continue;
    let state;
    try {
      state = JSON.parse(text);
    } catch {
      return undefined;
    }
    return typeof state === 'object' && state !== null && Array.isArray(state.covered) ? state : undefined;
  }
  return undefined;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

/**
 * `--primary`, else the primary branch `classifyRepository(root).primaryBranch` reports, found without
 * classifying every work item. The configuration is loaded first, as classifyRepository loads it, so a
 * configuration file that is not valid JSON still fails the command.
 */
function primaryBranch(root, options) {
  if (options.primary !== undefined) return options.primary;
  loadConfig(root);
  return fallbackPrimaryBranch(root);
}

/** The merge target `--target` names for the integrator lock; undefined without it, which means the primary branch's lock. */
function lockTarget(options, name) {
  if (options.target === undefined) return undefined;
  if (name !== 'integrator') throw new UsageError(`--target applies only to --name integrator, not to ${name}`);
  if (typeof options.target !== 'string' || options.target.length === 0) throw new UsageError('--target needs a branch name');
  return options.target;
}

/**
 * The work item of a lock command: `{ workItemId }` when `--work-item` is given, `{}` without it. The branch lock is one
 * lock per work item (WI-0275), so for it the option is required and must be a work-item identifier.
 */
function lockWorkItem(options, name) {
  if (name === 'branch') return { workItemId: workItem(options) };
  return options['work-item'] ? { workItemId: options['work-item'] } : {};
}

// The summary of a failing gate: the end of its output, where test runners and compilers report failures.
const SUMMARY_LINES = 60;
const SUMMARY_CHARACTERS = 8000;

function summarize(output) {
  const tail = output.replace(/\s+$/u, '').split('\n').slice(-SUMMARY_LINES).join('\n');
  return tail.length > SUMMARY_CHARACTERS ? tail.slice(-SUMMARY_CHARACTERS) : tail;
}

/**
 * Whether the work-item.json of `workItemId` committed on `branch` has status `complete`, read from the branch as the
 * dispatch classification reads it, never from the working tree or HEAD. False when it cannot be read.
 */
function mergedOnPrimary(root, workItemId, branch) {
  const text = git(root, ['show', `refs/heads/${branch}:.docs/work-items/${workItemId}/work-item.json`]);
  if (text === undefined) return false;
  try {
    return JSON.parse(text)?.status === 'complete';
  } catch {
    return false;
  }
}

function failUsage(message) {
  throw new UsageError(message);
}

/** The output of `git -C <root> <args>`, or undefined when Git fails (an empty output is a result, not a failure). */
function readGit(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/** The commit id `value` names in `root`, or undefined; a value that starts with `-` is never passed to Git as a revision. */
function commitOf(root, value) {
  if (value.startsWith('-')) return undefined;
  const commit = readGit(root, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`])?.trim();
  return commit || undefined;
}

// The diff options of `rebase-compare`: the same on both sides, whatever the user's Git configuration says.
const COMPARE_DIFF_OPTIONS = ['-c', 'core.quotepath=off', 'diff', '-U0', '--binary', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
const HUNK_MARK = '@@';

/** `diff` for one file without its `index` lines and with every hunk header replaced by a constant mark. */
function normalizedDiff(diff) {
  const kept = [];
  let inHeader = true;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inHeader = true;
    if (inHeader && line.startsWith('index ')) continue;
    if (line.startsWith('@@ ')) {
      inHeader = false;
      kept.push(HUNK_MARK);
      continue;
    }
    // The header of a binary patch ends at its first data line, as that of a text patch ends at its first hunk.
    if (inHeader && line.startsWith('GIT binary patch')) inHeader = false;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * The change `git diff -U0 <from> <to>` makes, as a map from each file it changes to its normalized diff. A Git failure
 * is a usage error: it must never read as an empty change.
 */
function changeOf(root, from, to) {
  const names = readGit(root, ['-c', 'core.quotepath=off', 'diff', '--name-only', '-z', '--no-renames', from, to]);
  if (names === undefined) throw new UsageError(`git cannot list the files that ${from} and ${to} differ in`);
  const change = new Map();
  for (const file of names.split('\0').filter(Boolean)) {
    const diff = readGit(root, [...COMPARE_DIFF_OPTIONS, from, to, '--', `:(literal)${file}`]);
    if (diff === undefined) throw new UsageError(`git cannot compare ${file} between ${from} and ${to}`);
    change.set(file, normalizedDiff(diff));
  }
  return change;
}

function primaryTip(root, branch) {
  return git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])?.trim() || undefined;
}

function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const GATE_TURN_POLL_MS = 100;
const GATE_TURN_FILE = /^([1-9][0-9]*)-[0-9a-f-]+$/u;
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * The ids of the processes below `root` (its children, their children, and so on), from one `ps` listing.
 * Empty when `ps` cannot list them. Taken while `root` is alive: once it has ended, its children belong to init.
 */
function descendantsOf(root) {
  if (!Number.isInteger(root)) return [];
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  if (listing.status !== 0 || typeof listing.stdout !== 'string') return [];
  const childrenOf = new Map();
  for (const line of listing.stdout.split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/u).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue;
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), pid]);
  }
  const found = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const pid of childrenOf.get(queue.shift()) ?? []) {
      if (found.includes(pid)) continue;
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

/** Alive and not a zombie: a killed process that its parent has not reaped yet holds no turn. */
function holdsTurn(pid) {
  if (!isAlive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
  } catch {
    return true;
  }
}

/**
 * Make the checkout able to run the gates without changing what they check: a package.json checkout gets
 * the installed node_modules of the repository the command was run from, else of the main checkout.
 * Throws when the checkout declares dependencies that cannot be found, so a missing installation is never
 * recorded as a failure of the primary branch. Returns the paths it created.
 */
function prepareCheckout(root, checkout) {
  const manifestPath = join(checkout, 'package.json');
  if (!existsSync(manifestPath)) return [];
  const target = join(checkout, 'node_modules');
  if (exists(target)) return [];
  const source = [root, mainCheckout(root)].filter(Boolean).map((directory) => join(directory, 'node_modules')).find((path) => existsSync(path));
  if (source) {
    symlinkSync(source, target, 'dir');
    return [target];
  }
  const manifest = readJsonFile(manifestPath);
  const declared = ['dependencies', 'devDependencies'].some((key) => Object.keys(manifest?.[key] ?? {}).length > 0);
  if (declared) throw new Error(`cannot prepare the checkout: package.json declares dependencies, but neither ${root} nor the main checkout has node_modules installed`);
  return [];
}

/** Environment for the gates: Git variables of the caller would point Git at another repository or index. */
function gateEnvironment() {
  const environment = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY']) delete environment[name];
  return environment;
}

const PREPARATION_RECORD = 'sdlc-worktree-preparation.json';

/**
 * The file that records the preparation of the worktree whose root is `root`: in the worktree's own Git directory, which
 * `git worktree remove` deletes with the worktree, never in the working tree. Undefined when Git cannot say.
 */
function preparationRecordPath(root) {
  const directory = git(root, ['rev-parse', '--absolute-git-dir'])?.trim();
  return directory ? join(directory, PREPARATION_RECORD) : undefined;
}

/** The preparation record of the worktree at `root` (`{ state: 'prepared' }` or `{ state: 'failed', command, exitCode }`), or undefined. */
function readPreparationRecord(root) {
  const path = preparationRecordPath(root);
  const record = path === undefined ? undefined : readJsonFile(path);
  return typeof record === 'object' && record !== null && (record.state === 'prepared' || record.state === 'failed') ? record : undefined;
}

/** Run one preparation command through the shell in `root`, its output on standard error; resolves to `{ exitCode }`. */
function runPreparationCommand(command, root) {
  return new Promise((resolveRun) => {
    let child;
    const forward = (signal) => child?.kill(signal);
    for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
    const finish = (result) => {
      for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
      resolveRun(result);
    };
    child = spawn(command, { shell: true, stdio: ['ignore', 2, 2], cwd: root, env: gateEnvironment() });
    child.on('error', (error) => {
      console.error(`sdlc-orchestrator-state: could not start the command: ${error.message}`);
      finish({ exitCode: 127 });
    });
    child.on('exit', (code, signal) => finish({ exitCode: exitStatus(code, signal) }));
  });
}

/** Run every gate in `checkout`, in order, each with its stdout and stderr captured together in one file. */
function runGates(gates, checkout, temporary) {
  const environment = gateEnvironment();
  return gates.map((command, index) => {
    const log = join(temporary, `gate-${index + 1}.log`);
    const descriptor = openSync(log, 'w');
    let run;
    try {
      run = spawnSync(command, { cwd: checkout, shell: true, stdio: ['ignore', descriptor, descriptor], env: environment });
    } finally {
      closeSync(descriptor);
    }
    let output = readFileSync(log, 'utf8');
    if (run.signal) output += `\n[terminated by ${run.signal}]`;
    if (run.error) output += `\n[${run.error.message}]`;
    const passed = run.error === undefined && run.status === 0;
    return { command, passed, exitCode: run.status ?? null, summary: passed ? null : summarize(output) };
  });
}

function removeCheckout(root, temporary, checkout, added, created) {
  if (!added) {
    rmSync(temporary, { recursive: true, force: true });
    return;
  }
  for (const path of created) {
    try {
      unlinkSync(path);
    } catch {
      // removed with the checkout below
    }
  }
  const removed = git(root, ['worktree', 'remove', '--force', checkout]) !== undefined;
  rmSync(temporary, { recursive: true, force: true });
  if (!removed) git(root, ['worktree', 'prune']);
}

// The schema of an sdlc CLI configuration layer (src/core/configuration.ts).
const SDLC_CONFIG_SCHEMA = 'https://schemas.handschuh.dev/sdlc/config/v1';

/**
 * The configuration of the caller's SDLC_CONFIG layer, to carry into the layer `validate` gives the CLI, which
 * reads one SDLC_CONFIG layer only: {} when SDLC_CONFIG is not set or its directory holds no config.json.
 * undefined when the CLI itself refuses the caller's layer (SDLC_CONFIG is not an absolute path to a real
 * directory, or its config.json is not a regular file holding a JSON object): the run then keeps the
 * caller's environment, so the CLI reports that layer as it does without this command.
 */
function callerConfigLayer() {
  const directory = process.env.SDLC_CONFIG;
  if (directory === undefined) return {};
  if (!isAbsolute(directory)) return undefined;
  try {
    if (!lstatSync(directory).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const file = join(directory, 'config.json');
  try {
    if (!lstatSync(file).isFile()) return undefined;
  } catch (error) {
    return error?.code === 'ENOENT' ? {} : undefined;
  }
  const value = readJsonFile(file);
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

/** Run node with `args` in `cwd`, passing its standard output and standard error through; returns its exit status. */
function runPassingThrough(args, cwd, environment) {
  const run = spawnSync(process.execPath, args, { cwd, env: environment, stdio: ['ignore', 'inherit', 'inherit'] });
  if (run.error) throw new Error(`cannot run ${args[0]}: ${run.error.message}`);
  if (run.status === null) {
    console.error(`sdlc-orchestrator-state: ${args[0]} was terminated by ${run.signal}`);
    return 1;
  }
  return run.status;
}

/**
 * The name of the turn file of a run: `<pid>-<runId>`, and for a run that names a work item (gate-run, load-run)
 * `<pid>-<runId>-<kind>-<hex of the work item>`, `<kind>` being 0 for a gate run and 1 for a load-run. Only the
 * name carries the kind and the work item: the file's content stays the bare ticket and the name keeps the form
 * GATE_TURN_FILE accepts, so a state script of an earlier version, which a running agent may still hold in
 * memory, reads these files as the ordinary turns of gate runs.
 */
function turnFileName(runId, kind, workItemId) {
  if (workItemId === null) return `${process.pid}-${runId}`;
  return `${process.pid}-${runId}-${kind === 'load' ? 1 : 0}-${Buffer.from(workItemId, 'utf8').toString('hex')}`;
}

const TURN_NAME_SUFFIX = /^[1-9][0-9]*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-([01])-((?:[0-9a-f]{2})+))?$/u;

/** The kind (`gate` or `load`) and the work item (null when the name has none) a turn file name carries. */
function turnOwner(name) {
  const match = TURN_NAME_SUFFIX.exec(name);
  return { kind: match?.[1] === '1' ? 'load' : 'gate', workItemId: match?.[2] === undefined ? null : Buffer.from(match[2], 'hex').toString('utf8') };
}

/**
 * Each run that waits for or holds a turn also has a mark: a file of its turn file's name in `gate-starts`, beside the
 * turn directory, which keeps one file per run with a bare ticket. The run writes `announced` there before it creates its
 * turn file and `running` when it starts, so a turn file without a mark is one of an earlier version of this script.
 */
function markPath(directory, name) {
  return join(dirname(directory), 'gate-starts', name);
}

/** Removes the turn file of a run and then its mark: in this order, a mark that is missing beside a turn file is never that of an ended run. */
function freeTurn(directory, name) {
  rmSync(join(directory, name), { force: true });
  rmSync(markPath(directory, name), { force: true });
}

/**
 * The run of the turn file `name`: its ticket number (null while its process is still choosing one), its kind, its work
 * item (null for a run that names none) and its mark (`running`, `announced`, or null for a run of an earlier version).
 * Undefined when the run has ended in the meantime.
 */
function readTurn(directory, name) {
  let content;
  try {
    content = readFileSync(join(directory, name), 'utf8');
  } catch {
    return undefined;
  }
  let mark = null;
  try {
    mark = readFileSync(markPath(directory, name), 'utf8') === 'running' ? 'running' : 'announced';
  } catch {
    if (!existsSync(join(directory, name))) return undefined;
  }
  return { name, number: /^[1-9][0-9]*$/u.test(content) ? Number(content) : null, ...turnOwner(name), mark };
}

/**
 * The turns of the other live gate-run, load-run and primary-gates processes (see readTurn). A turn file whose process is
 * dead is removed with its mark: their name is unique to that dead run, so no live run can lose its files this way.
 */
function otherTurns(directory, own) {
  const turns = [];
  for (const name of readdirSync(directory)) {
    const match = GATE_TURN_FILE.exec(name);
    if (name === own || !match) continue;
    if (!holdsTurn(Number(match[1]))) {
      freeTurn(directory, name);
      continue;
    }
    const turn = readTurn(directory, name);
    if (turn !== undefined) turns.push(turn);
  }
  return turns;
}

/**
 * The work items that the owner records of the held integrator locks of every merge target name. It reads the lock
 * directories of the Git common directory, two levels above the turn directory, itself: integratorLocks of the library
 * starts Git processes, and this is read at every look of a waiting run at the queue.
 */
function integratorWorkItems(directory) {
  const common = dirname(dirname(directory));
  const lock = integratorLockName();
  const named = new Set();
  for (const entry of readdirSync(common)) {
    if (entry !== lock && !entry.startsWith(`${lock}.`)) continue;
    const workItemId = readJsonFile(join(common, entry, 'owner.json'))?.workItemId;
    if (typeof workItemId === 'string') named.add(workItemId);
  }
  return named;
}

/**
 * Whether the run of the turn `own` may run its command beside the turns `others`, at most `limit` gate runs running at
 * once. Against it stand every other run that is running, whatever its ticket, and every waiting run that is ahead of it:
 * the gate runs of the work items `integrators` names (see integratorWorkItems) are ahead of all others, and otherwise a
 * lower ticket is ahead, ties broken by name. While a run of an earlier version of this script, which knows no such
 * order, waits or runs, the tickets alone decide.
 *   - a gate run needs fewer than `limit` gate runs against it, and no load-run of another work item;
 *   - a load-run needs no gate run of another work item against it, and takes no part in the limit; gate runs of its own
 *     work item neither hold it back nor are held back by it.
 * A run that names no work item (primary-gates and its probes) is of no work item, so every load-run holds it back and is
 * held back by it.
 */
function mayRun(own, others, limit, integrators) {
  const byTicket = [own, ...others].some((turn) => turn.mark === null);
  const rank = (turn) => (!byTicket && turn.kind === 'gate' && integrators.has(turn.workItemId) ? 0 : 1);
  const isAhead = (turn) => turn.number !== null
    && (rank(turn) - rank(own) || turn.number - own.number || (turn.name < own.name ? -1 : 1)) < 0;
  const against = others.filter((turn) => turn.mark === 'running' || isAhead(turn));
  const ofAnotherWorkItem = (turn) => turn.workItemId === null || turn.workItemId !== own.workItemId;
  if (own.kind === 'load') return !against.some((turn) => turn.kind === 'gate' && ofAnotherWorkItem(turn));
  return against.filter((turn) => turn.kind === 'gate').length < limit && !against.some((turn) => turn.kind === 'load' && ofAnotherWorkItem(turn));
}

/**
 * Waits until this run holds one of `limit` turns shared by every worktree of the repository (Lamport's bakery, for
 * `limit` holders). The file is created empty (choosing), then given a ticket one above every ticket it can see; a run
 * starts once no other run is choosing and mayRun allows it, the kind and the work item of each run being those of its
 * file name (see turnFileName). Because a run of the work item an integrator lock names passes runs that started waiting
 * earlier, a ticket no longer says which runs execute: a run marks itself `running` and then looks at the queue once
 * more, so that of two runs that decide at the same moment at least one sees the other's mark, and steps back when
 * mayRun refuses it now. Nothing is ever freed by a cleanup the run itself has to perform: a run whose process has died
 * holds nothing.
 */
async function takeGateTurn(directory, own, limit) {
  mkdirSync(directory, { recursive: true });
  const mark = markPath(directory, own);
  mkdirSync(dirname(mark), { recursive: true });
  writeFileSync(mark, 'announced');
  const path = join(directory, own);
  closeSync(openSync(path, 'wx'));
  const number = 1 + Math.max(0, ...otherTurns(directory, own).map((turn) => turn.number ?? 0));
  writeFileSync(path, String(number));
  const self = { name: own, number, ...turnOwner(own), mark: 'announced' };
  const allowed = (others) => mayRun(self, others, limit, integratorWorkItems(directory));
  for (;;) {
    const others = otherTurns(directory, own);
    if (!others.some((turn) => turn.number === null) && allowed(others)) {
      writeFileSync(mark, 'running');
      if (allowed(otherTurns(directory, own))) return path;
      writeFileSync(mark, 'announced');
    }
    await sleep(GATE_TURN_POLL_MS);
  }
}

// The only command lines a record validation can be: plain words separated by spaces, so that the shell runs one program
// with the words as they are written (WI-0352).
const PLAIN_COMMAND_LINE = /^[A-Za-z0-9_./:=@,+ -]+$/u;

/**
 * Whether `path`, resolved against the current directory with `.` and `..` segments resolved in its text (as node resolves
 * the path of its program), is the file `file` of an sdlc package directory: a directory whose package.json has the name of
 * this installation's.
 */
function isSdlcPackageFile(path, file) {
  const absolute = resolve(process.cwd(), path);
  if (!absolute.endsWith(`/${file}`) || !statSync(absolute).isFile()) return false;
  const name = readJsonFile(join(SDLC_ROOT, 'package.json'))?.name;
  return typeof name === 'string' && readJsonFile(join(absolute.slice(0, -file.length), 'package.json'))?.name === name;
}

/** Whether `words` are those of a `work-item validate`, `work-item trace` or `task validate` of the sdlc CLI or of `STATE validate`. */
function validationWords(words) {
  const [program, path] = words;
  let rest;
  if (program === 'sdlc') {
    rest = words.slice(1);
  } else if (program === 'node') {
    // A path that begins with `-` is an option of node, which then runs a later word.
    if (path === undefined || path.startsWith('-')) return false;
    if (isSdlcPackageFile(path, 'bin/cli.js')) rest = words.slice(2);
    else return words[2] === 'validate' && isSdlcPackageFile(path, '.claude/scripts/sdlc-orchestrator-state.mjs');
  } else {
    // The shell searches PATH for a word without `/` and takes one with `=` as an assignment; the operating system resolves
    // `..` through a symbolic link, unlike the check of the file.
    if (!program.includes('/') || program.includes('=') || program.split('/').includes('..') || !isSdlcPackageFile(program, 'bin/cli.js')) return false;
    rest = words.slice(1);
  }
  const [group, action] = rest[0] === '--repository' ? rest.slice(2) : rest;
  return (group === 'work-item' && (action === 'validate' || action === 'trace')) || (group === 'task' && action === 'validate');
}

/**
 * Whether the command line of a gate-run of `workItemId` is a record validation, which takes no turn (see gate-run above).
 * A command that `gates --work-item <workItemId>` prints is none, and neither is anything that cannot be decided.
 */
function isRecordValidation(root, workItemId, command) {
  if (!PLAIN_COMMAND_LINE.test(command)) return false;
  const words = (line) => line.split(/\s+/u).filter(Boolean);
  const called = words(command);
  try {
    return validationWords(called) && !loadConfig(root, workItemId).gates.some((gate) => isDeepStrictEqual(words(gate), called));
  } catch {
    return false;
  }
}

const GATE_WAIT_DEFAULT_TIMEOUT_SECONDS = 90;
const GATE_WAIT_EXIT_IN_PROGRESS = 4;
const GATE_WAIT_POLL_MS = 1000;
/** A `gate-start` event with no turn file older than this belongs to a run whose process is gone: gate-run creates its turn file at once. */
const GATE_WAIT_NO_TURN_FILE_MS = 30_000;
/** How long a run that seems to be gone is given before the records are read again, so that a run between its two last writes is not missed. */
const GATE_WAIT_CONFIRM_MS = 300;

/**
 * The runs of `agent` for `workItemId` that the records show, in the order of their `gate-start` events, each with its
 * `state`: `ended` (a `gate-end` event without `continues`), `ended-without-result` (the turn file names a process that is
 * gone, or there is no turn file and the run has a `gate-end` event or its `gate-start` event is older than
 * GATE_WAIT_NO_TURN_FILE_MS), `running` (a turn that holds one of the `limit` turns as takeGateTurn gives them: marked
 * `running`, or one mayRun allows) or `waiting`. A run with several commands is one run: its command, exit code and run
 * time are those of its last `gate-end` event, its wait that of its first; while it is in progress its command is the one
 * that started last. `logPosition` is the line of the event log that holds its latest `gate-end` event, or its
 * `gate-start` event while it has none: of the runs that are over, the highest is the one that ended last.
 * It reads the event log and lists the turn files and never writes or removes anything (otherTurns removes the turn
 * files of dead processes).
 */
function gateRuns(root, workItemId, agent, limit) {
  const runs = new Map();
  let log = '';
  try {
    log = readFileSync(join(stateDirectory(root), 'events.jsonl'), 'utf8');
  } catch {
    // no event log: no runs
  }
  for (const [logPosition, line] of log.split('\n').entries()) {
    if (!line.includes('"gate-')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.workItemId !== workItemId || event.agent !== agent || typeof event.runId !== 'string') continue;
    const run = runs.get(event.runId);
    if (event.type === 'gate-start') {
      if (run === undefined) runs.set(event.runId, { runId: event.runId, command: event.command, startedAt: Date.parse(event.at), logPosition });
      else run.command = event.command;
    } else if (event.type === 'gate-end' && run !== undefined) {
      run.first ??= event;
      Object.assign(run, { end: event, logPosition });
    }
  }

  const directory = join(stateDirectory(root), 'gate-turns');
  const turns = [];
  let names = [];
  try {
    names = readdirSync(directory);
  } catch {
    // no turn directory: no turn files
  }
  for (const name of names) {
    const match = GATE_TURN_FILE.exec(name);
    if (!match) continue;
    const turn = readTurn(directory, name);
    if (turn !== undefined) turns.push({ ...turn, alive: holdsTurn(Number(match[1])) });
  }

  const live = turns.filter((turn) => turn.alive);
  const integrators = integratorWorkItems(directory);
  return [...runs.values()].map((run) => {
    const entry = { runId: run.runId, command: run.command, state: 'ended', exitCode: null, waitMs: null, runMs: null, logPosition: run.logPosition };
    const { first, end } = run;
    if (end !== undefined && end.continues !== true) {
      return { ...entry, command: end.command ?? run.command, exitCode: end.invocationExitCode ?? end.exitCode, waitMs: first.waitMs, runMs: end.runMs };
    }
    // The run id follows the pid; turnFileName appends the kind and the work item to it, an earlier state script nothing.
    const turn = turns.find(({ name }) => `${name.slice(name.indexOf('-') + 1)}-`.startsWith(`${run.runId}-`));
    if (turn === undefined) {
      // A run that has ended a command held its turn, so without a turn file it holds it no more.
      if (end !== undefined || Date.now() - run.startedAt > GATE_WAIT_NO_TURN_FILE_MS) return { ...entry, state: 'ended-without-result' };
      return { ...entry, state: 'waiting' };
    }
    if (!turn.alive) return { ...entry, state: 'ended-without-result' };
    if (turn.number === null) return { ...entry, state: 'waiting' };
    const holds = turn.mark === 'running' || mayRun(turn, live.filter((other) => other.name !== turn.name), limit, integrators);
    return { ...entry, state: holds ? 'running' : 'waiting' };
  });
}

const GATE_RUN_IN_PROGRESS = new Set(['waiting', 'running']);

/**
 * gateRuns, read once more after a short pause when a run seems to be gone: it may be between removing its turn file and logging
 * `gate-end`, or have ended after the event log was read and before its turn file was checked.
 */
async function confirmedGateRuns(root, workItemId, agent, limit) {
  const runs = gateRuns(root, workItemId, agent, limit);
  if (!runs.some((run) => run.state === 'ended-without-result')) return runs;
  await sleep(GATE_WAIT_CONFIRM_MS);
  return gateRuns(root, workItemId, agent, limit);
}

/** The exit status a shell reports: the exit code, or 128 plus the number of the signal that ended it. */
function exitStatus(code, signal) {
  if (code !== null) return code;
  const number = osConstants.signals[signal];
  return Number.isInteger(number) ? 128 + number : 1;
}

/**
 * gate-run and load-run: log `<kind>-start`, wait for the turn of the run (see takeGateTurn), run each of `commands`
 * once, in order, through the shell in the current directory with the output of this process, log `<kind>-end` and
 * return the status of the last command it ran (128 plus the signal number when a signal ended it). The sequence stops at
 * the first command that does not exit 0, and after a command during which this process received a signal; then, when
 * that command exited 0 and others were left, the status is that of the signal. Each later command has its own
 * `<kind>-start` when it starts, and `waitMs` 0; a `<kind>-end` that another command follows carries `continues: true`.
 * With `takesTurn` false (a record validation) the run has no turn file and does not wait, and its events carry
 * `turn: false`. A signal that arrives while a command runs is delivered to every process of the command, and to no
 * process outside it; before the first command, the run ends without starting it.
 */
async function runCounted(root, { kind, workItemId, agent, commands, limit, takesTurn = true }) {
  const directory = join(stateDirectory(root), 'gate-turns');
  const runId = randomUUID();
  const own = turnFileName(runId, kind, workItemId);
  const run = (command) => ({ runId, workItemId, agent, command, ...(takesTurn ? {} : { turn: false }) });
  const startedAt = Date.now();
  logEvent(root, { type: `${kind}-start`, ...run(commands[0]) });

  let child; // the command that runs now
  let started = false; // whether the first command has started
  let received; // the first signal that arrived after that
  const onSignal = (signal) => {
    if (!started) {
      freeTurn(directory, own);
      process.exit(exitStatus(null, signal));
    }
    received ??= signal;
    if (!child) return;
    const below = descendantsOf(child.pid);
    // The shell first, so that it starts no further command; then everything it started.
    child.kill(signal);
    for (const pid of below) {
      try {
        process.kill(pid, signal);
      } catch {
        // already gone
      }
    }
  };
  for (const signal of FORWARDED_SIGNALS) process.on(signal, onSignal);
  try {
    if (takesTurn) await takeGateTurn(directory, own, limit);
    for (let index = 0; ; index += 1) {
      const command = commands[index];
      if (index > 0) logEvent(root, { type: `${kind}-start`, ...run(command) });
      const commandStart = Date.now();
      const ended = await new Promise((resolveRun) => {
        child = spawn(command, { shell: true, stdio: 'inherit', cwd: process.cwd() });
        started = true;
        child.on('error', (error) => resolveRun({ error }));
        child.on('exit', (code, signal) => resolveRun({ code, signal }));
      });
      child = undefined;
      const commandEnd = Date.now();
      if (ended.error) {
        console.error(`sdlc-orchestrator-state: could not start the command: ${ended.error.message}`);
      }
      const exitCode = ended.error ? 127 : exitStatus(ended.code, ended.signal);
      const left = index < commands.length - 1 && exitCode === 0;
      // A signal that arrived while the command ran is handled before the next one would start. Nothing is awaited between
      // this and that start, so a signal that arrives later is delivered to the next command.
      if (left) await sleep(10);
      const continues = left && received === undefined;
      const invocationExitCode = left && !continues ? exitStatus(null, received) : undefined;
      if (!continues) freeTurn(directory, own);
      logEvent(root, {
        type: `${kind}-end`,
        ...run(command),
        waitMs: index === 0 ? commandStart - startedAt : 0,
        runMs: commandEnd - commandStart,
        exitCode,
        ...(continues ? { continues } : {}),
        ...(invocationExitCode === undefined ? {} : { invocationExitCode }),
      });
      if (!continues) return invocationExitCode ?? exitCode;
    }
  } finally {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, onSignal);
    freeTurn(directory, own);
  }
}

const REQUEST_ACTIONS = { approve: 'accepted', reject: 'rejected' };

/**
 * `request approve <key>` and `request reject <key> --reason <text>`: the action and the key are positional,
 * which the option parser does not accept, so they are taken off before it runs.
 */
function requestArguments(rest) {
  const [action, key, ...more] = rest;
  if (!(action in REQUEST_ACTIONS)) throw new UsageError(`request needs an action: request approve <key> or request reject <key> --reason <text>`);
  if (key === undefined || key.startsWith('--')) throw new UsageError(`request ${action} needs the key of a draft`);
  return { action, key, options: parse(more) };
}

/** A claim without the configuration it pins: that stays in the claim file (and `status`) for `config --work-item`. */
function withoutConfig(claim) {
  if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) return claim;
  const { config: _pinned, ...rest } = claim;
  return rest;
}

/**
 * primary-gates and primary-gates-rerun: run every configured gate on the tip of the primary branch in a
 * temporary detached checkout, record the result for that branch, log it and print it. With `reuse`, a
 * result already recorded for the current tip is printed instead and no gate runs and no turn is taken. The
 * gates run while the process holds one of the `gateConcurrency` gate-run turns, which it waits for otherwise.
 * The record is written only after every gate has run, so a run that cannot create or prepare the checkout
 * leaves it as it was.
 */
async function runPrimaryGates(root, options, reuse) {
  const branch = primaryBranch(root, options);
  const commit = primaryTip(root, branch);
  if (!commit) throw new Error(`the primary branch ${branch} does not exist; no gate was run and nothing was recorded`);
  const recorded = readPrimaryGates(root, branch);
  if (reuse && recorded?.commit === commit) {
    print(recorded);
    return recorded.passed ? 0 : 3;
  }
  const config = loadConfig(root);
  const gates = config.gates;
  const limit = gateLimit(config);
  // One turn covers every gate of the run; the checkout is created and removed within it.
  return withGateTurn(root, limit, () => runGatesInCheckout(root, branch, commit, gates));
}

/** `gateConcurrency` of `config`, refused when it is not an integer of at least 1, as gate-run refuses it. */
function gateLimit(config) {
  const limit = config.gateConcurrency;
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError(`gateConcurrency must be an integer of at least 1, not ${JSON.stringify(limit)}`);
  return limit;
}

/**
 * Runs `work` while this process holds one of `limit` turns shared with gate-run, the file named with its own
 * pid so that a run that ends in any way, a killed process included, holds nothing (see holdsTurn).
 */
async function withGateTurn(root, limit, work) {
  const turnDirectory = join(stateDirectory(root), 'gate-turns');
  const turn = `${process.pid}-${randomUUID()}`;
  try {
    await takeGateTurn(turnDirectory, turn, limit);
    return await work();
  } finally {
    freeTurn(turnDirectory, turn);
  }
}

/**
 * Check out `commit` in a temporary detached checkout, run `gates` there in order and remove the checkout again.
 * Returns the result of each gate. Throws when the checkout cannot be created or prepared. Records nothing.
 */
function checkGatesAt(root, branch, commit, gates) {
  const temporary = mkdtempSync(join(tmpdir(), 'sdlc-primary-gates-'));
  const checkout = join(temporary, 'checkout');
  let added = false;
  let created = [];
  try {
    try {
      execFileSync('git', ['-C', root, 'worktree', 'add', '--detach', '--quiet', checkout, commit], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gateEnvironment(),
      });
      added = true;
    } catch (error) {
      throw new Error(`cannot create a checkout of ${branch} at ${commit}: ${String(error?.stderr ?? error?.message ?? error).trim()}`);
    }
    created = prepareCheckout(root, checkout);
    return runGates(gates, checkout, temporary);
  } finally {
    removeCheckout(root, temporary, checkout, added, created);
  }
}

/** The part of runPrimaryGates that runs while it holds a turn: check out `commit`, run `gates`, record and report. */
function runGatesInCheckout(root, branch, commit, gates) {
  const result = recordPrimaryResult(root, branch, commit, checkGatesAt(root, branch, commit, gates), false);
  print(result);
  return result.passed ? 0 : 3;
}

/** True when `ancestor` is `commit` or one of its ancestors. */
function isAncestor(root, ancestor, commit) {
  return git(root, ['merge-base', '--is-ancestor', ancestor, commit]) !== undefined;
}

/** Runs `work` while holding the short mutex of the primary-gates files of `branch`; a dead owner holds nothing. */
function withBranchLock(root, branch, work) {
  const directory = join(stateDirectory(root), 'primary-gates-locks');
  mkdirSync(directory, { recursive: true });
  const lock = join(directory, `${encodeURIComponent(branch)}.lock`);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, 'pid'), String(process.pid));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let owner = Number.NaN;
      try {
        owner = Number(readFileSync(join(lock, 'pid'), 'utf8'));
      } catch {
        // its owner is between creating the directory and naming itself
      }
      let abandoned = Number.isInteger(owner) && !holdsTurn(owner);
      if (!abandoned && !Number.isInteger(owner)) {
        try {
          abandoned = Date.now() - lstatSync(lock).mtimeMs > 10_000;
        } catch {
          abandoned = false;
        }
      }
      if (abandoned) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`the primary-gates mutex ${lock} stayed held by process ${owner}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Record the result of running `results` at `commit`, as primary-gates does: the record of the branch, and the
 * `primary-gates` event. A verification does not replace the record of a commit that contains its own (a later
 * tip's result, which an earlier tip that ends late must not overwrite). A passing result updates the last
 * passing commit of the branch and removes the master-broken signal when its tip is `commit` or an ancestor.
 */
function recordPrimaryResult(root, branch, commit, results, verification) {
  const result = { branch, commit, passed: results.every((gate) => gate.passed), gates: results, at: new Date().toISOString() };
  return withBranchLock(root, branch, () => {
    const recorded = readPrimaryGates(root, branch);
    const stale = verification && recorded !== undefined && recorded.commit !== commit && isAncestor(root, commit, recorded.commit);
    if (!stale) writeJsonFile(primaryGatesPath(root, branch), result);
    logEvent(root, { type: 'primary-gates', branch, commit, passed: result.passed, failing: results.filter((gate) => !gate.passed).map((gate) => gate.command), ...(stale ? { stale: true } : {}) });
    if (result.passed) notePrimaryPass(root, branch, commit);
    return result;
  });
}

/** A passing result at `commit`, under the branch mutex: remember it as the last good commit and clear the signal it covers. */
function notePrimaryPass(root, branch, commit) {
  const passed = readPrimaryGatesPassed(root, branch);
  if (passed === undefined || passed.commit === commit || !isAncestor(root, commit, passed.commit)) {
    writeJsonFile(primaryGatesPassedPath(root, branch), { branch, commit, at: new Date().toISOString() });
  }
  const signal = readMasterBroken(root, branch);
  if (signal !== undefined && isAncestor(root, signal.tip, commit)) {
    rmSync(masterBrokenPath(root, branch), { force: true });
    logEvent(root, { type: 'master-broken-cleared', branch, tip: signal.tip, passedAt: commit });
  }
}

/**
 * The commits of `branch` whose recorded result passed and that are ancestors of `commit` (not `commit` itself):
 * the last passing commit and the recorded result when it passed. The latest of them, the one that contains the
 * others, or undefined when there is none.
 */
function lastGoodCommit(root, branch, commit) {
  const recorded = readPrimaryGates(root, branch);
  const candidates = [readPrimaryGatesPassed(root, branch)?.commit, recorded?.passed ? recorded.commit : undefined]
    .filter((candidate) => typeof candidate === 'string' && candidate !== commit && isAncestor(root, candidate, commit));
  return candidates.reduce((best, candidate) => (best === undefined || isAncestor(root, best, candidate) ? candidate : best), undefined);
}

/** True when a passing result is recorded for a commit that contains `commit` and is not `commit` itself. */
function passedLater(root, branch, commit) {
  const recorded = readPrimaryGates(root, branch);
  return [readPrimaryGatesPassed(root, branch)?.commit, recorded?.passed ? recorded.commit : undefined]
    .some((candidate) => typeof candidate === 'string' && candidate !== commit && isAncestor(root, commit, candidate));
}

/**
 * The first bad merge between `lastGood` (passing) and `commit` (failing): the earliest merge commit of the
 * first-parent history in `lastGood..commit` at which the gates fail, by binary search, so that a range of n
 * merges takes at most ceil(log2(n)) probes; a merge `commit` itself is known bad and is not probed. Null
 * when no merge of the range is bad (a failing tip that is no merge on top of passing merges) or a probe cannot run.
 * A probe runs every gate in a temporary checkout within a turn and records nothing.
 */
async function bisectFirstBadMerge(root, branch, commit, lastGood, gates, limit) {
  const merges = (git(root, ['rev-list', '--first-parent', '--merges', '--reverse', `${lastGood}..${commit}`]) ?? '').split('\n').filter(Boolean);
  let low = 0;
  let high = merges.at(-1) === commit ? merges.length - 1 : merges.length;
  let probes = 0;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    probes += 1;
    const results = await withGateTurn(root, limit, () => checkGatesAt(root, branch, merges[middle], gates));
    if (results.every((gate) => gate.passed)) low = middle + 1;
    else high = middle;
  }
  return { firstBadMerge: low < merges.length ? merges[low] : null, probes };
}

/**
 * The detached process of `primary-gates-verify` (internal command `primary-gates-verify-run --primary <branch>
 * --commit <commit>`): verify `commit`, record the result, and set, update or clear the master-broken signal.
 * Logs a `primary-gates-verify` event with phase `end` and its outcome whatever happens.
 */
async function runVerification(root, options) {
  const branch = required(options, 'primary');
  const commit = required(options, 'commit');
  const end = { type: 'primary-gates-verify', phase: 'end', branch, commit };
  try {
    const config = loadConfig(root);
    const gates = config.gates;
    const limit = gateLimit(config);
    const results = await withGateTurn(root, limit, () => checkGatesAt(root, branch, commit, gates));
    const failing = results.filter((gate) => !gate.passed).map((gate) => gate.command);
    if (failing.length === 0) {
      recordPrimaryResult(root, branch, commit, results, true);
      logEvent(root, { ...end, outcome: 'passed' });
      return;
    }
    // Under the mutex: a failure that a passing result of a later commit covers sets nothing; otherwise the signal
    // is set at once (the hold must not wait for the bisect), and the bisect is the part that takes long.
    const decision = withBranchLock(root, branch, () => {
      if (passedLater(root, branch, commit)) return { superseded: true };
      const signal = readMasterBroken(root, branch);
      const at = new Date().toISOString();
      if (signal !== undefined) {
        if (signal.tip !== commit && isAncestor(root, commit, signal.tip)) return { signal };
        const updated = { ...signal, tip: commit, gates: failing, at };
        writeJsonFile(masterBrokenPath(root, branch), updated);
        return { signal: updated };
      }
      const lastGood = lastGoodCommit(root, branch, commit) ?? null;
      const set = { branch, tip: commit, gates: failing, firstBadMerge: null, lastGood, at };
      writeJsonFile(masterBrokenPath(root, branch), set);
      logEvent(root, { type: 'master-broken-set', branch, tip: commit, gates: failing, lastGood });
      return { signal: set, bisect: lastGood !== null };
    });
    if (decision.superseded) {
      logEvent(root, { ...end, outcome: 'superseded' });
      return;
    }
    let probes = 0;
    if (decision.bisect) {
      let found = { firstBadMerge: null, probes: 0 };
      try {
        found = await bisectFirstBadMerge(root, branch, commit, decision.signal.lastGood, gates, limit);
      } catch (error) {
        logEvent(root, { type: 'primary-gates-verify', phase: 'bisect-failed', branch, commit, error: error instanceof Error ? error.message : String(error) });
      }
      probes = found.probes;
      withBranchLock(root, branch, () => {
        const current = readMasterBroken(root, branch);
        if (current === undefined || current.firstBadMerge !== null || current.lastGood !== decision.signal.lastGood) return;
        writeJsonFile(masterBrokenPath(root, branch), { ...current, firstBadMerge: found.firstBadMerge });
        logEvent(root, { type: 'master-broken-located', branch, tip: current.tip, firstBadMerge: found.firstBadMerge, probes });
      });
    }
    recordPrimaryResult(root, branch, commit, results, true);
    logEvent(root, { ...end, outcome: 'failed', probes });
  } catch (error) {
    logEvent(root, { ...end, outcome: 'error', error: error instanceof Error ? error.message : String(error) });
  }
}

/** Starts the detached verification of the tip of `branch`; null when the branch does not exist. */
function startPrimaryVerification(root, branch) {
  const commit = primaryTip(root, branch);
  if (!commit) return null;
  const child = spawn(process.execPath, [import.meta.filename, 'primary-gates-verify-run', '--repository', root, '--primary', branch, '--commit', commit], {
    cwd: root, env: process.env, detached: true, stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
  logEvent(root, { type: 'primary-gates-verify', phase: 'start', branch, commit, pid: child.pid ?? null });
  return { commit, pid: child.pid ?? null };
}

/** `text` on one line: every run of whitespace is one space. */
function oneLine(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

/**
 * Runs `git -C <cwd> <args>` without the caller's Git variables, capturing its output: { status, stdout, stderr }.
 * Never throws; a Git that cannot run, or is ended by a signal, has status 1 and its error in `stderr`.
 */
function runGit(cwd, args) {
  const run = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...gateEnvironment(), GIT_MERGE_AUTOEDIT: 'no' }, maxBuffer: 64 * 1024 * 1024,
  });
  const failure = run.error ? run.error.message : run.signal ? `terminated by ${run.signal}` : '';
  return { status: run.status ?? 1, stdout: run.stdout ?? '', stderr: `${run.stderr ?? ''}${failure}` };
}

/** Git's error text for a failed run, on one line. */
function gitError(run) {
  return oneLine(run.stderr.trim() || run.stdout.trim() || `git exited with status ${run.status}`);
}

/** The paths of the worktrees of `directory`'s repository, and the branches they have checked out. */
function listedWorktrees(directory) {
  const run = runGit(directory, ['worktree', 'list', '--porcelain']);
  if (run.status !== 0) return [];
  return run.stdout.split('\n\n').map((block) => {
    const lines = block.split('\n');
    return { path: lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length), branch: lines.find((line) => line.startsWith('branch '))?.slice('branch '.length) };
  }).filter((entry) => entry.path !== undefined);
}

/**
 * `land-plan`: land the accepted plan of the request-only work item `id` in one run under the integrator lock.
 * See the usage comment above for the checks, the merge, the steps after it, the report and the exit statuses.
 */
function landPlan(root, options) {
  const id = workItem(options);
  const round = integer(options, 'round');
  const commit = required(options, 'commit');
  if (!/^[0-9a-f]{7,64}$/iu.test(commit)) throw new UsageError('--commit must be a commit id');
  const configured = loadConfig(root).commitTrailer;
  const trailer = (typeof configured === 'string' && configured.trim().length > 0 ? configured : options.trailer ?? '').trim();
  if (trailer.length === 0) throw new UsageError('no commit trailer: commitTrailer is empty in the configuration and --trailer is not given; nothing was taken or changed');
  const primary = primaryBranch(root, options);
  const branch = `${id}-planning`;
  const report = {
    workItemId: id, round, commit, primary, trailer, previousTip: null, planningTip: null, mergeCommit: null, overlaps: [], declined: null,
    validation: null, dependents: null, cleanup: [], refusal: null, failure: null,
  };
  // The report and the one line on standard error of an outcome that is not a landing.
  const finish = (status) => {
    logEvent(root, { type: 'land-plan', workItemId: id, round, commit, mergeCommit: report.mergeCommit, failure: report.failure ? { phase: report.failure.phase, name: report.failure.name } : null });
    print(report);
    if (report.failure) console.error(`sdlc-orchestrator-state: land-plan ${id}: ${report.failure.phase} ${report.failure.name}: ${report.failure.message}`);
    return status;
  };
  const refuse = (lock, holder) => {
    const by = typeof holder?.owner === 'string' ? holder.owner : 'an unknown owner';
    report.refusal = { lock, holder };
    report.failure = { phase: 'refusal', name: `${lock}-lock`, message: `the ${lock} lock is held by ${by}${typeof holder?.workItemId === 'string' ? ` for ${holder.workItemId}` : ''}; nothing was changed` };
    return finish(2);
  };
  const failCheck = (name, message) => {
    report.failure = { phase: 'check', name, message: `${oneLine(message)}; nothing was merged or changed` };
    return finish(3);
  };

  const holder = { owner: 'sdlc-integrator', workItemId: id };
  const taken = acquireLock(root, 'integrator', holder, primary);
  logEvent(root, { type: taken.acquired ? 'lock' : 'lock-refused', lock: 'integrator', target: primary, owner: holder.owner, heldBy: taken.acquired ? undefined : taken.owner });
  if (!taken.acquired) return refuse('integrator', taken.owner);
  try {
    const mainLock = lockOwner(root, 'main-checkout');
    if (mainLock !== null) return refuse('main-checkout', mainLock);
    const main = mainCheckout(root);
    if (!main) throw new Error(`cannot find the main checkout of ${root}`);
    const base = `.docs/work-items/${id}`;

    // The checks before the merge, in this order; the first that fails stops the command.
    const onPrimary = (path) => runGit(main, ['cat-file', '-e', `refs/heads/${primary}:${base}/${path}`]).status === 0;
    if (!onPrimary('work-item-request.md') || onPrimary('work-item.json')) {
      return failCheck('request-only', `${id} is not request-only on ${primary}: it needs ${base}/work-item-request.md and no ${base}/work-item.json there`);
    }
    const item = classifyRepository(root, { primary }).items.find((entry) => entry.workItemId === id);
    const newest = runGit(main, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]).stdout.trim();
    if (item?.stage !== 'plan-integrate') {
      return failCheck('strategy-review', `the dispatch classification lists ${id} in stage ${item?.stage ?? 'none'}, not plan-integrate${item?.reason ? ` (${item.reason})` : ''}`);
    }
    if (item.round !== round) return failCheck('strategy-review', `the dispatch classification lists round ${item.round} of ${id} for plan-integrate, not round ${round}`);
    if (newest.length === 0) return failCheck('strategy-review', `--commit ${commit} is not a commit of this repository`);
    if (item.commit !== newest) return failCheck('strategy-review', `the newest planning commit of ${id} is ${item.commit}, not ${commit}`);
    report.declined = typeof item.declined === 'string' ? item.declined : null;

    const worktree = listedWorktrees(main).find((entry) => entry.branch === `refs/heads/${branch}`)?.path;
    if (worktree === undefined) return failCheck('planning-worktree', `no worktree has ${branch} checked out`);
    const dirty = runGit(worktree, ['status', '--porcelain']);
    if (dirty.status !== 0) return failCheck('planning-worktree', `git status failed in ${worktree}: ${gitError(dirty)}`);
    if (dirty.stdout.trim().length > 0) return failCheck('planning-worktree', `${worktree} has uncommitted changes: ${oneLine(dirty.stdout.trim().split('\n').slice(0, 3).join(', '))}`);
    const changed = runGit(main, ['diff', '--name-only', `refs/heads/${primary}...refs/heads/${branch}`, '--']);
    if (changed.status !== 0) return failCheck('planning-paths', `cannot list the files ${branch} changes: ${gitError(changed)}`);
    const outside = changed.stdout.split('\n').filter((path) => path.length > 0 && !path.startsWith(`${base}/`));
    if (outside.length > 0) return failCheck('planning-paths', `${branch} changes ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''} outside ${base}/`);
    const head = runGit(main, ['symbolic-ref', '--short', '--quiet', 'HEAD']).stdout.trim();
    if (head !== primary) return failCheck('main-checkout', `the main checkout ${main} is on ${head || 'a detached HEAD'}, not on ${primary}`);
    const tracked = runGit(main, ['status', '--porcelain', '--untracked-files=no']);
    if (tracked.status !== 0) return failCheck('main-checkout', `git status failed in ${main}: ${gitError(tracked)}`);
    if (tracked.stdout.trim().length > 0) return failCheck('main-checkout', `the main checkout ${main} has staged or modified tracked files: ${oneLine(tracked.stdout.trim().split('\n').slice(0, 3).join(', '))}`);
    const overlap = planningOverlap(root, primary, id);
    if (overlap.error) return failCheck('overlap', `the overlap check cannot be made: ${overlap.error}`);
    report.overlaps = overlap.overlaps;
    report.previousTip = runGit(main, ['rev-parse', `refs/heads/${primary}`]).stdout.trim() || null;
    report.planningTip = runGit(main, ['rev-parse', `refs/heads/${branch}`]).stdout.trim() || null;

    // The merge: one -m per paragraph; always --no-ff, with the repository's hooks.
    const paragraphs = [`Merge branch '${branch}'`];
    if (report.overlaps.length > 0) paragraphs.push(['Overlaps:', ...report.overlaps.map((entry) => `${entry.workItemId}: ${entry.paths.join(', ')}`)].join('\n'));
    if (report.declined !== null) paragraphs.push(`Declined findings: the planner declined the required findings of strategy review round ${round} as out of proportion to the request: ${report.declined}`);
    paragraphs.push(trailer);
    const merged = runGit(main, ['merge', '--no-ff', '--no-edit', ...paragraphs.flatMap((paragraph) => ['-m', paragraph]), branch]);
    const tip = runGit(main, ['rev-parse', `refs/heads/${primary}`]).stdout.trim();
    const secondParent = runGit(main, ['rev-parse', '--verify', '--quiet', `${tip}^2`]).stdout.trim();
    if (tip === report.previousTip || secondParent !== report.planningTip) {
      let error = merged.status === 0 ? `git merge exited 0 but did not create a merge of ${branch}` : gitError(merged);
      if (runGit(main, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).status === 0) {
        const aborted = runGit(main, ['merge', '--abort']);
        error += aborted.status === 0 ? '; the merge was aborted' : `; git merge --abort failed: ${gitError(aborted)}`;
      }
      report.failure = { phase: 'merge', name: 'merge', message: `git merge --no-ff ${branch} failed: ${error}; ${branch}, its worktree and the planning state were kept` };
      return finish(3);
    }
    report.mergeCommit = tip;
    // The verification of the new tip starts at once and is not waited for; a failure to start it fails nothing.
    try { startPrimaryVerification(root, primary); } catch { /* the merge stands */ }

    // After the merge every step runs, whatever an earlier one reports, and the merge is never reverted.
    const cli = spawnSync(process.execPath, [join(SDLC_ROOT, 'bin', 'cli.js'), 'work-item', 'validate', '--work-item', id, '--json'], {
      cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gateEnvironment(), maxBuffer: 64 * 1024 * 1024,
    });
    let findings = [];
    try {
      const response = JSON.parse(cli.stdout ?? '');
      findings = [...(Array.isArray(response.findings) ? response.findings : []), ...(Array.isArray(response.objects) ? response.objects : []).flatMap((object) => object?.findings ?? [])].map(String);
    } catch {
      // not JSON: the text of the run is the finding
    }
    const passed = cli.error === undefined && cli.status === 0;
    if (!passed && findings.length === 0) findings = [oneLine(cli.error?.message ?? (`${cli.stderr ?? ''}${cli.stdout ?? ''}`.trim() || `the validation exited with status ${cli.status}`))];
    report.validation = { outcome: passed ? 'succeeded' : 'failed', exitCode: cli.status ?? null, findings: passed ? [] : findings };
    // Record dependents (WI-0171): only after a valid validation, and before the cleanup. A failed command or commit
    // puts the map back as the merge left it.
    const map = '.docs/work-item-dependents.json';
    report.dependents = { outcome: 'skipped', changed: false, commit: null };
    if (report.validation.outcome === 'succeeded') {
      const restore = () => {
        if (runGit(main, ['cat-file', '-e', `HEAD:${map}`]).status === 0) runGit(main, ['restore', '--source=HEAD', '--staged', '--worktree', '--', map]);
        else {
          runGit(main, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', map]);
          rmSync(join(main, map), { force: true });
        }
      };
      const failDependents = (error) => {
        restore();
        report.dependents = { outcome: 'failed', changed: false, commit: null, error: oneLine(error) };
      };
      const update = spawnSync(process.execPath, [join(SDLC_ROOT, 'bin', 'cli.js'), 'work-item', 'update-dependents'], {
        cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gateEnvironment(), maxBuffer: 64 * 1024 * 1024,
      });
      if (update.error !== undefined || update.status !== 0) {
        failDependents(update.error?.message ?? (`${update.stderr ?? ''}${update.stdout ?? ''}`.trim() || `work-item update-dependents exited with status ${update.status}`));
      } else {
        const changedMap = runGit(main, ['status', '--porcelain', '--', map]);
        if (changedMap.status !== 0) failDependents(`git status failed: ${gitError(changedMap)}`);
        else if (changedMap.stdout.trim().length === 0) report.dependents = { outcome: 'succeeded', changed: false, commit: null };
        else {
          const staged = runGit(main, ['add', '--', map]);
          const committed = staged.status === 0 ? runGit(main, ['commit', '-m', `${id}: chore(work-item): record dependents`, '-m', trailer, '--', map]) : staged;
          if (committed.status !== 0) failDependents(`could not commit ${map}: ${gitError(committed)}`);
          else report.dependents = { outcome: 'succeeded', changed: true, commit: runGit(main, ['rev-parse', `refs/heads/${primary}`]).stdout.trim() || null };
        }
      }
    }
    const step = (name, run) => {
      let outcome;
      try {
        outcome = run();
      } catch (error) {
        outcome = { error: oneLine(error instanceof Error ? error.message : error) };
      }
      report.cleanup.push({ step: name, outcome: outcome.error === undefined ? 'succeeded' : 'failed', ...(outcome.error === undefined ? {} : { error: outcome.error }) });
    };
    const fromGit = (run) => (run.status === 0 ? {} : { error: gitError(run) });
    step('worktree-remove', () => fromGit(runGit(main, ['worktree', 'remove', worktree])));
    step('branch-delete', () => fromGit(runGit(main, ['branch', '-d', branch])));
    step('worktree-prune', () => fromGit(runGit(main, ['worktree', 'prune'])));
    step('confirm', () => {
      const left = [];
      if (runGit(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0) left.push(`the branch ${branch}`);
      if (listedWorktrees(main).some((entry) => entry.path === worktree)) left.push(`the worktree ${worktree}`);
      return left.length === 0 ? {} : { error: `still there: ${left.join(' and ')}` };
    });
    step('clear-planning-state', () => {
      updateItemState(root, id, (current) => {
        const next = { ...current };
        delete next.planning;
        return next;
      });
      logEvent(root, { type: 'clear', workItemId: id, key: 'planning' });
      return {};
    });
    const failedStep = report.cleanup.find((entry) => entry.outcome === 'failed');
    if (report.validation.outcome === 'failed') {
      const shown = report.validation.findings;
      report.failure = {
        phase: 'validation', name: 'validation', findings: shown,
        message: `${id} does not validate after the merge (${shown.length} finding${shown.length === 1 ? '' : 's'}): ${oneLine(shown[0])}; the merge ${report.mergeCommit} stays`,
      };
    } else if (report.dependents.outcome === 'failed') {
      report.failure = { phase: 'dependents', name: 'record-dependents', message: `record-dependents failed: ${report.dependents.error}; the merge ${report.mergeCommit} stays` };
    } else if (failedStep) {
      report.failure = { phase: 'cleanup', name: failedStep.step, message: `${failedStep.step} failed: ${failedStep.error}; the merge ${report.mergeCommit} stays` };
    }
    return finish(report.failure ? 3 : 0);
  } finally {
    const released = releaseLock(root, 'integrator', holder, { target: primary });
    logEvent(root, { type: 'unlock', lock: 'integrator', target: primary, ...holder, released: released.released });
  }
}

const commands = {
  config(root, options) {
    const config = loadConfig(root, options['work-item'] === undefined ? undefined : workItem(options, true));
    const value = options.key === undefined ? config : config[options.key] ?? null;
    // A string is printed as it is: an empty value must read as empty in a shell, not as `""`.
    if (options.key !== undefined && typeof value === 'string') console.log(value);
    else print(value);
  },

  gates(root, options) {
    for (const gate of loadConfig(root, options['work-item'] === undefined ? undefined : workItem(options, true)).gates) console.log(gate);
  },

  // Writes nothing to stdout, and to stderr only its own errors, all of them before any command starts.
  async 'gate-run'(root, options) {
    // The steward has no work item, so its name is accepted as `claim` accepts it; every other value must be a work-item identifier.
    const workItemId = options['work-item'] === 'steward' ? 'steward' : workItem(options);
    const agent = required(options, 'agent');
    const commandLines = required(options, 'command');
    // Refused before anything starts or is logged: no command of the invocation runs.
    if (commandLines.some((command) => command.length === 0)) throw new UsageError(commandLines.length === 1 ? 'missing --command' : 'an empty --command among several; no command was run');
    const limit = loadConfig(root).gateConcurrency;
    if (!Number.isInteger(limit) || limit < 1) throw new UsageError(`gateConcurrency must be an integer of at least 1, not ${JSON.stringify(limit)}`);
    // A worktree whose latest preparation failed runs no gate, so a missing installation is never recorded as a failed gate.
    const worktree = repositoryRoot(process.cwd()) ?? root;
    const preparation = readPreparationRecord(worktree);
    if (preparation?.state === 'failed') {
      throw new UsageError(`no gate runs in ${worktree}: its preparation failed, the command "${preparation.command}" exited with status ${preparation.exitCode}; run prepare-worktree --work-item ${workItemId} there first`);
    }
    const takesTurn = commandLines.length > 1 || !isRecordValidation(root, workItemId, commandLines[0]);
    return runCounted(root, { kind: 'gate', workItemId, agent, commands: commandLines, limit, takesTurn });
  },

  // As gate-run, with its own events and its own place in the turns (see takeGateTurn); no limit applies to it.
  async 'load-run'(root, options) {
    const workItemId = workItem(options);
    const agent = required(options, 'agent');
    const command = required(options, 'command');
    return runCounted(root, { kind: 'load', workItemId, agent, commands: [command], limit: Infinity });
  },

  // Prepares the worktree it is started in. Standard output: one JSON line on success; the commands' output goes to standard error.
  async 'prepare-worktree'(root, options) {
    const id = workItem(options);
    const primary = primaryBranch(root, {});
    let context;
    try {
      context = JSON.parse(git(root, ['show', `refs/heads/${primary}:.docs/work-items/${id}/work-item.json`]) ?? 'null')?.context?.branch?.name;
    } catch {
      context = undefined;
    }
    if (typeof context !== 'string' || context.length === 0) throw new UsageError(`${id} has no context branch in its work-item.json on ${primary}`);
    const branch = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim() || undefined;
    if (branch !== context) {
      throw new UsageError(`cannot prepare ${root}: ${branch === undefined ? 'no branch' : `the branch ${branch}`} is checked out there, not the context branch ${context} of ${id}`);
    }
    const recordPath = preparationRecordPath(root);
    if (recordPath === undefined) throw new Error(`cannot find the Git directory of ${root}`);
    const record = readPreparationRecord(root);
    if (record?.state === 'prepared') {
      print({ workItemId: id, worktree: root, prepared: true, ran: false });
      return 0;
    }
    const commandLines = loadConfig(root, id).worktreePreparation;
    if (!Array.isArray(commandLines) || commandLines.length === 0) {
      rmSync(recordPath, { force: true });
      print({ workItemId: id, worktree: root, prepared: false, ran: false, configured: false });
      return 0;
    }
    const commands = [];
    let failed;
    for (const command of commandLines) {
      const started = Date.now();
      const { exitCode } = await runPreparationCommand(command, root);
      commands.push({ command, exitCode, durationMs: Date.now() - started });
      if (exitCode !== 0) {
        failed = { command, exitCode };
        break;
      }
    }
    logEvent(root, { type: 'worktree-prepare', workItemId: id, worktree: root, commands });
    writeJsonFile(recordPath, { state: failed ? 'failed' : 'prepared', workItemId: id, ...(failed ?? {}), at: new Date().toISOString() });
    if (failed) {
      console.error(`sdlc-orchestrator-state: the preparation of ${root} failed: the command "${failed.command}" exited with status ${failed.exitCode}`);
      return 3;
    }
    print({ workItemId: id, worktree: root, prepared: true, ran: true, commands });
    return 0;
  },

  // Read-only: no turn, no state change, no event (see gateRuns).
  async 'gate-wait'(root, options) {
    const workItemId = workItem(options);
    const agent = required(options, 'agent');
    const timeoutSeconds = options.timeout === undefined ? GATE_WAIT_DEFAULT_TIMEOUT_SECONDS : integer(options, 'timeout');
    const limit = gateLimit(loadConfig(root));
    const deadline = Date.now() + timeoutSeconds * 1000;

    let runs = await confirmedGateRuns(root, workItemId, agent, limit);
    // What had ended before the command started is older than what it reports.
    const finishedBefore = new Set(runs.filter((run) => !GATE_RUN_IN_PROGRESS.has(run.state)).map((run) => run.runId));
    while (runs.some((run) => GATE_RUN_IN_PROGRESS.has(run.state)) && Date.now() < deadline) {
      await sleep(Math.max(1, Math.min(GATE_WAIT_POLL_MS, deadline - Date.now())));
      runs = await confirmedGateRuns(root, workItemId, agent, limit);
    }

    const printRuns = (listed) => print({ workItemId, agent, timeoutSeconds, runs: listed.map(({ logPosition, ...run }) => run) });
    const inProgress = runs.filter((run) => GATE_RUN_IN_PROGRESS.has(run.state));
    if (inProgress.length > 0) {
      printRuns(inProgress);
      return GATE_WAIT_EXIT_IN_PROGRESS;
    }
    const since = runs.filter((run) => !finishedBefore.has(run.runId));
    // Runs overlap, so the run started last need not be the one that ended last.
    printRuns(since.length > 0 ? since : runs.toSorted((a, b) => a.logPosition - b.logPosition).slice(-1));
    return 0;
  },

  status(root) {
    const directory = join(stateDirectory(root), 'items');
    const items = {};
    if (existsSync(directory)) {
      for (const name of readdirSync(directory).filter((file) => file.endsWith('.json')).sort()) items[name.slice(0, -5)] = readJsonFile(join(directory, name));
    }
    print({
      repository: root,
      entry: entryOwner(root),
      claims: listClaims(root),
      // The branch locks (one per work item) are not listed here: the classification names the holder of each in its reason.
      locks: Object.fromEntries(LOCK_NAMES.filter((name) => name !== 'branch').map((name) => [name, name === 'integrator' ? integratorLocks(root) : lockOwner(root, name)])),
      items,
    });
  },

  claim(root, options) {
    const id = workItem(options, true);
    const path = claimPath(root, id);
    const record = {
      workItemId: id, stage: required(options, 'stage'), agent: required(options, 'agent'),
      ...(options.round !== undefined ? { round: integer(options, 'round') } : {}),
      entryPid: entryOwner(root)?.pid ?? null, at: new Date().toISOString(), config: loadConfig(root),
    };
    mkdirSync(resolve(path, '..'), { recursive: true });
    const existing = readJsonFile(path);
    if (existing) {
      print({ claimed: false, heldBy: withoutConfig(existing) });
      return 2;
    }
    // The branch refresher (WI-0275) holds a work item's branch lock while it changes the branch. Both sides write
    // first and check second, so they cannot both proceed: here the claim is written and then the lock is checked,
    // there the lock is taken and then the claims are checked.
    const refused = () => {
      const heldBy = WORK_ITEM_ID.test(id) ? lockOwner(root, 'branch', undefined, id) : null;
      return heldBy === null ? undefined : heldBy;
    };
    const refuse = (heldBy) => {
      logEvent(root, { type: 'claim-refused', workItemId: id, stage: record.stage, agent: record.agent, lock: 'branch', heldBy });
      print({ claimed: false, lock: 'branch', heldBy });
      return 2;
    };
    const early = refused();
    if (early !== undefined) return refuse(early);
    writeJsonFile(path, record);
    const late = refused();
    if (late !== undefined) {
      rmSync(path, { force: true });
      return refuse(late);
    }
    logEvent(root, { type: 'claim', ...withoutConfig(record) });
    print({ claimed: true, claim: withoutConfig(record) });
    return 0;
  },

  release(root, options) {
    const id = workItem(options, true);
    const path = claimPath(root, id);
    const existing = readJsonFile(path);
    rmSync(path, { force: true });
    logEvent(root, { type: 'release', workItemId: id, agent: existing?.agent, stage: existing?.stage });
    print({ released: existing !== undefined, claim: existing ? withoutConfig(existing) : null });
  },

  // Run by the dispatcher when its session starts. Only claims are released: a lock of an ended session
  // keeps its stale handling, and a needs-user flag stays, so the classification decides what follows.
  'release-ended'(root, options) {
    const unexpected = Object.keys(options);
    if (unexpected.length > 0) throw new UsageError(`release-ended takes no options besides --repository; got --${unexpected[0]}`);
    const entry = entryOwner(root);
    const directory = join(stateDirectory(root), 'claims');
    const released = [];
    // The claim files listClaims reads, in its order; each file is removed by its own name, never by a
    // path built from the record it holds.
    for (const name of existsSync(directory) ? readdirSync(directory).filter((file) => file.endsWith('.json')).sort() : []) {
      const claim = readJsonFile(join(directory, name));
      if (typeof claim !== 'object' || claim === null || Array.isArray(claim) || !isStale(claim, entry)) continue;
      rmSync(join(directory, name), { force: true });
      logEvent(root, { type: 'release-ended', workItemId: claim.workItemId, stage: claim.stage, agent: claim.agent, endedSession: claim.entryPid });
      released.push(claim);
    }
    print({ released });
  },

  // Run by the dispatcher at the start of every dispatch cycle (WI-0324). With `staleLock` `release-integrator-when-clean`
  // it releases each integrator lock that the classification reports stale for a gone holder (not the merge train's lock) when
  // the main checkout passes its checks, the same ones the classification names in the reason of a lock it keeps. It starts and
  // repairs nothing: the only things it writes are the lock directory it removes and the event it logs.
  'release-stale-integrator-locks'(root, options) {
    const unexpected = Object.keys(options);
    if (unexpected.length > 0) throw new UsageError(`release-stale-integrator-locks takes no options besides --repository; got --${unexpected[0]}`);
    const released = [];
    if (sessionConfiguration(root).config.staleLock !== 'release-integrator-when-clean') {
      print({ released });
      return;
    }
    const entry = entryOwner(root);
    for (const attention of classifyRepository(root).attention) {
      if (attention.kind !== 'stale-lock' || attention.lock !== 'integrator' || typeof attention.target !== 'string') continue;
      const { target, owner } = attention;
      // The merge train's lock is judged by its process, whatever its entry session says.
      if (typeof owner !== 'object' || owner === null || owner.owner === MERGE_TRAIN_OWNER) continue;
      if (mainCheckoutFindings(root, target).failed.length > 0) continue;
      // The lock must still be the one that was classified: another holder may have taken it since.
      if (!isDeepStrictEqual(lockOwner(root, 'integrator', target), owner)) continue;
      const condition = isStale(owner, entry) ? 'entry-session-ended' : 'no-integrator-claim';
      const result = releaseLock(root, 'integrator', { owner: owner.owner, workItemId: owner.workItemId }, { override: true, target });
      if (!result.released) continue;
      const heldBy = { owner: owner.owner ?? null, workItemId: owner.workItemId ?? null, entryPid: owner.entryPid ?? null };
      const release = { lock: 'integrator', target, heldBy, condition };
      logEvent(root, { type: 'stale-lock-released', ...release });
      released.push(release);
    }
    print({ released });
  },

  lock(root, options) {
    const name = required(options, 'name');
    const target = lockTarget(options, name);
    const owner = { owner: required(options, 'owner'), ...lockWorkItem(options, name) };
    if (options.pid !== undefined) owner.pid = integer(options, 'pid');
    const result = acquireLock(root, name, owner, target);
    logEvent(root, { type: result.acquired ? 'lock' : 'lock-refused', lock: name, ...(target !== undefined ? { target } : {}), ...(name === 'branch' ? { workItemId: owner.workItemId } : {}), owner: options.owner, heldBy: result.acquired ? undefined : result.owner });
    print(result);
    return result.acquired ? 0 : 2;
  },

  unlock(root, options) {
    const name = required(options, 'name');
    const target = lockTarget(options, name);
    const caller = { owner: required(options, 'owner'), ...lockWorkItem(options, name) };
    const reason = options.override === undefined ? undefined : required(options, 'override');
    const { released, heldBy } = releaseLock(root, name, caller, { override: reason !== undefined, target });
    const targeted = target !== undefined ? { target } : {};
    if (!released && heldBy !== null) {
      logEvent(root, { type: 'unlock-refused', lock: name, ...targeted, ...caller, heldBy });
      print({ released, heldBy });
      return 2;
    }
    const overridden = reason !== undefined && heldBy !== null;
    logEvent(root, { type: 'unlock', lock: name, ...targeted, ...caller, released, ...(overridden ? { heldBy } : {}), ...(reason !== undefined ? { reason } : {}) });
    print(overridden ? { released, heldBy } : { released });
    return 0;
  },

  planning(root, options) {
    const id = workItem(options);
    const status = required(options, 'status');
    if (!PLANNING_STATUSES.includes(status)) throw new UsageError(`--status must be one of ${PLANNING_STATUSES.join(', ')}`);
    if (status !== 'drafting') required(options, 'reason');
    let round;
    if (status === 'findings-declined') {
      round = Number(required(options, 'round'));
      if (!Number.isInteger(round) || round < 1) throw new UsageError('--round must be an integer of at least 1');
    }
    const state = updateItemState(root, id, (current) => {
      const planning = { ...(current.planning ?? {}), status, at: new Date().toISOString() };
      if (options.tier !== undefined) planning.tier = options.tier;
      if (options.reason !== undefined) planning.reason = options.reason;
      else if (status === 'drafting') delete planning.reason;
      if (round !== undefined) planning.round = round;
      else delete planning.round;
      if (status === 'upgrade-requested') planning.upgraded = true;
      return { ...current, planning };
    });
    logEvent(root, { type: 'planning', workItemId: id, ...state.planning });
    print(state.planning);
  },

  overlap(root, options) {
    const id = workItem(options);
    const primary = primaryBranch(root, options);
    const result = planningOverlap(root, primary, id);
    print(result);
    if (result.error) return 1;
    return result.overlaps.length > 0 ? 3 : 0;
  },

  // Merges and removes in the main checkout; see the usage above. Exit 0 landed, 2 refused, 3 failed.
  'land-plan'(root, options) {
    return landPlan(root, options);
  },

  handoff(root, options) {
    const id = workItem(options);
    const reason = required(options, 'reason');
    const brief = stdin().trim();
    if (brief.length === 0) throw new UsageError('the brief for the implementer must be given on standard input');
    const briefPath = join(stateDirectory(root), 'handoffs', `${id}.md`);
    // Inside the step, so the record and its brief change together and a refused change leaves the earlier brief.
    const state = updateItemState(root, id, (current) => {
      mkdirSync(resolve(briefPath, '..'), { recursive: true });
      writeFileSync(briefPath, `${brief}\n`);
      return { ...current, handoff: { reason, briefPath, at: new Date().toISOString() } };
    });
    logEvent(root, { type: 'handoff', workItemId: id, reason });
    print(state.handoff);
  },

  // Read-only: no logEvent and no write, and no classification, which may store a changed configuration.
  refreshed(root, options) {
    const id = workItem(options);
    const fallback = primaryBranch(root, options);
    let record;
    try {
      record = JSON.parse(git(root, ['show', `${fallback}:.docs/work-items/${id}/work-item.json`]) ?? '');
    } catch {
      record = undefined;
    }
    const branch = typeof record?.context?.branch?.name === 'string' ? record.context.branch.name : undefined;
    const primary = options.primary ?? record?.context?.mergeTarget?.branch ?? fallback;
    const tip = branch === undefined ? undefined : primaryTip(root, branch);
    const primaryCommit = primaryTip(root, primary);
    const refresh = readRefresh(root, id) ?? null;
    const gates = loadConfig(root, id).gates;
    const covers = tip !== undefined && refreshCoversTip(refresh, tip, gates);
    const onPrimary = tip !== undefined && primaryCommit !== undefined ? git(root, ['merge-base', '--is-ancestor', primaryCommit, tip]) !== undefined : false;
    print({ workItemId: id, branch: branch ?? null, tip: tip ?? null, primaryBranch: primary, primaryTip: primaryCommit ?? null, refresh, covers, onPrimary });
    return covers ? 0 : 3;
  },

  // Read-only (WI-0328): no logEvent, no item state and no configuration; Git is only read.
  'rebase-compare'(root, options) {
    const commits = {};
    for (const [name, key] of [['old-base', 'oldBase'], ['accepted-tip', 'acceptedTip'], ['rebased-tip', 'rebasedTip']]) {
      const value = required(options, name);
      commits[key] = commitOf(root, value) ?? failUsage(`--${name} "${value}" names no commit of this repository`);
    }
    const primary = options.primary ?? fallbackPrimaryBranch(root);
    const primaryCommit = primaryTip(root, primary) ?? failUsage(`the primary branch "${primary}" does not exist`);
    const newBase = readGit(root, ['merge-base', commits.rebasedTip, primaryCommit])?.trim();
    if (!newBase) throw new UsageError(`the rebased tip ${commits.rebasedTip} and the primary branch "${primary}" have no merge base`);
    const accepted = changeOf(root, commits.oldBase, commits.acceptedTip);
    const rebased = changeOf(root, newBase, commits.rebasedTip);
    const files = [...new Set([...accepted.keys(), ...rebased.keys()])].sort().filter((file) => accepted.get(file) !== rebased.get(file));
    const outcome = files.length === 0 ? 'identical' : 'different';
    print({ outcome, ...commits, newBase, primaryBranch: primary, files });
    return outcome === 'identical' ? 0 : 1;
  },

  flag(root, options) {
    const id = workItem(options, true);
    const needsUser = { by: required(options, 'by'), reason: required(options, 'reason'), at: new Date().toISOString() };
    updateItemState(root, id, (current) => ({ ...current, needsUser }));
    logEvent(root, { type: 'flag', workItemId: id, ...needsUser });
    print(needsUser);
  },

  hold(root, options) {
    const id = workItem(options);
    const reason = options.reason;
    const hold = { ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}), at: new Date().toISOString() };
    updateItemState(root, id, (current) => ({ ...current, hold }));
    logEvent(root, { type: 'hold', workItemId: id, ...hold });
    print(hold);
  },

  pause(root, options) {
    const stage = pausableStage(options);
    const pause = { stage, reason: options.reason === undefined || options.reason.length === 0 ? null : options.reason, at: new Date().toISOString() };
    updatePauses(root, () => {
      const current = recordedPauses(root);
      const index = current.findIndex((entry) => entry.stage === stage);
      return index < 0 ? [...current, pause] : current.map((entry, position) => (position === index ? pause : entry));
    });
    logEvent(root, { type: 'pause', ...pause });
    print(pause);
  },

  resume(root, options) {
    const stage = pausableStage(options);
    let pause = null;
    updatePauses(root, () => {
      const current = recordedPauses(root);
      pause = current.find((entry) => entry.stage === stage) ?? null;
      return pause === null ? KEEP_STATE : current.filter((entry) => entry !== pause);
    });
    logEvent(root, { type: 'resume', stage });
    print({ resumed: pause !== null, stage, pause });
  },

  'wait-planning'(root, options) {
    const id = workItem(options);
    const on = options.on ?? [];
    if (on.length === 0) throw new UsageError('missing --on; name every work item whose plan this work item waits for, each with its own --on');
    // A work item of another repository is named by its global work-item reference (WI-0384).
    const entries = on.map((value) => {
      const entry = planningWaitEntry(root, value);
      if (entry === null) throw new UsageError(`--on ${JSON.stringify(value)} is not a work-item identifier or a global work-item reference`);
      if (entry === id) throw new UsageError(`--on ${value} names the waiting work item itself`);
      return entry;
    });
    const by = required(options, 'by');
    const reason = required(options, 'reason');
    const state = updateItemState(root, id, (current) => {
      const recorded = Array.isArray(current.planningWait?.on) ? current.planningWait.on : [];
      const waitsOn = planningWaitUnion(root, recorded, entries);
      return { ...current, planningWait: { on: waitsOn, by, reason, at: new Date().toISOString() } };
    });
    logEvent(root, { type: 'wait-planning', workItemId: id, ...state.planningWait });
    print(state.planningWait);
  },

  clear(root, options) {
    const id = workItem(options, true);
    const key = required(options, 'key');
    const keys = { planning: ['planning'], handoff: ['handoff'], scope: ['scopeRequest'], rereview: ['reReview'], 'needs-user': ['needsUser'], hold: ['hold'], all: null };
    if (!(key in keys)) throw new UsageError(`--key must be one of ${Object.keys(keys).join(', ')}`);
    // A merged work item has no integration left to hold, so its kept tip goes (WI-0213); read from the primary branch.
    const merged = key === 'rereview' && mergedOnPrimary(root, id, fallbackPrimaryBranch(root));
    const state = updateItemState(root, id, (current) => {
      if (key === 'handoff' || key === 'all') rmSync(join(stateDirectory(root), 'handoffs', `${id}.md`), { force: true });
      if (keys[key] === null) return {};
      const next = { ...current };
      if (merged) delete next.clearedReReview;
      // An accepted re-review keeps holding integrations after the reviewer clears its request (WI-0201).
      else if (key === 'rereview' && typeof current.reReview?.tip === 'string') {
        next.clearedReReview = { tip: current.reReview.tip, by: current.reReview.by, clearedAt: new Date().toISOString() };
      }
      for (const name of keys[key]) delete next[name];
      return next;
    });
    logEvent(root, { type: 'clear', workItemId: id, key });
    print({ cleared: key, state, path: itemStatePath(root, id) });
  },

  rereview(root, options) {
    const id = workItem(options);
    const tip = required(options, 'tip');
    if (!/^[0-9a-f]{7,64}$/u.test(tip)) throw new UsageError('--tip must be a commit id');
    const files = options.file ?? [];
    if (files.length === 0) throw new UsageError('missing --file; name the files of the rebase that stopped on a conflict: every file both the primary branch and the work item changed and every file whose conflict was resolved');
    const reReview = { tip, files, by: required(options, 'by'), at: new Date().toISOString() };
    updateItemState(root, id, (current) => ({ ...current, reReview }));
    logEvent(root, { type: 'rereview', workItemId: id, ...reReview });
    print(reReview);
  },

  'scope-request'(root, options) {
    const id = workItem(options);
    const task = required(options, 'task');
    const reason = required(options, 'reason');
    const by = required(options, 'by');
    const paths = options.path ?? [];
    if (paths.length === 0) throw new UsageError('missing --path; give every path the work needs, each with its own --path');
    const refuseOpen = (open) => {
      print({ requested: false, reason: 'a scope request is already open for this work item; wait for its review', open });
      return 2;
    };
    const earlier = readItemState(root, id).scopeRequest;
    if (earlier?.status === 'requested') return refuseOpen(earlier);
    const primary = primaryBranch(root, options);
    const check = scopeRequestCheck(root, primary, id, task, paths);
    // `forbidden` is written only when a requested path overlaps a forbiddenFileWrites entry.
    const forbidden = check.forbidden?.length ? { forbidden: check.forbidden } : {};
    if (check.problems.length > 0) {
      logEvent(root, { type: 'scope-request-refused', workItemId: id, task, paths, by, problems: check.problems, ...forbidden });
      print({ requested: false, problems: check.problems, overlaps: check.overlaps, ...forbidden });
      return 3;
    }
    const scopeRequest = {
      status: 'requested', task, taskPath: check.taskPath, branch: check.branch, paths: check.paths, overlaps: check.overlaps, ...forbidden, reason, by,
      at: new Date().toISOString(),
    };
    let open;
    updateItemState(root, id, (current) => {
      if (current.scopeRequest?.status !== 'requested') return { ...current, scopeRequest };
      open = current.scopeRequest;
      return KEEP_STATE;
    });
    if (open !== undefined) return refuseOpen(open);
    logEvent(root, { type: 'scope-request', workItemId: id, ...scopeRequest });
    print({ requested: true, scopeRequest });
    return 0;
  },

  'scope-check'(root, options) {
    const id = workItem(options);
    const open = readItemState(root, id).scopeRequest;
    if (open?.status !== 'requested') throw new UsageError(`${id} has no open scope request`);
    const check = scopeRequestCheck(root, primaryBranch(root, options), id, open.task, open.paths);
    print({ request: open, problems: check.problems, overlaps: check.overlaps, ...(check.forbidden?.length ? { forbidden: check.forbidden } : {}) });
    return check.problems.length > 0 ? 3 : 0;
  },

  'scope-resolve'(root, options) {
    const id = workItem(options);
    const decision = required(options, 'decision');
    if (!SCOPE_DECISIONS.includes(decision)) throw new UsageError(`--decision must be one of ${SCOPE_DECISIONS.join(', ')}`);
    const by = required(options, 'by');
    if (decision === 'rejected') required(options, 'reason');
    const requireOpen = (record) => {
      if (record?.status !== 'requested') throw new UsageError(`${id} has no open scope request`);
    };
    requireOpen(readItemState(root, id).scopeRequest);
    const resolution = { decision, by, ...(options.reason ? { reason: options.reason } : {}), at: new Date().toISOString() };
    let open;
    updateItemState(root, id, (current) => {
      open = current.scopeRequest;
      if (open?.status !== 'requested') return KEEP_STATE;
      const next = { ...current };
      delete next.scopeRequest;
      if (decision === 'rejected') {
        next.needsUser = { by, reason: `scope request for ${open.paths.join(', ')} rejected: ${options.reason}`, at: resolution.at };
      }
      return next;
    });
    requireOpen(open);
    logEvent(root, { type: 'scope-resolve', workItemId: id, task: open.task, paths: open.paths, ...resolution });
    print({ resolved: true, request: open, ...resolution });
  },

  'amend-request'(root, options) {
    const id = workItem(options);
    const reason = required(options, 'reason');
    const by = required(options, 'by');
    const targets = options.target ?? [];
    const texts = options.text ?? [];
    if (targets.length === 0) throw new UsageError('missing --target; give every amendment the work needs, each --target with its own --text');
    if (targets.length !== texts.length) throw new UsageError(`${targets.length} --target option(s) and ${texts.length} --text option(s); give each --target its own --text`);
    const refuseOpen = (open) => {
      print({ requested: false, reason: 'an amendment request is already open for this work item; wait for its review', open });
      return 2;
    };
    const earlier = readItemState(root, id).amendment;
    if (earlier?.status === 'requested') return refuseOpen(earlier);
    const conflictsWith = options['conflicts-with'] ?? [];
    const check = amendmentRequestCheck(root, primaryBranch(root, options), id, targets.map((target, index) => ({ target, text: texts[index] })), conflictsWith);
    if (check.problems.length > 0) {
      logEvent(root, { type: 'amend-request-refused', workItemId: id, targets, by, problems: check.problems });
      print({ requested: false, problems: check.problems });
      return 3;
    }
    const amendment = { status: 'requested', branch: check.branch, amendments: check.amendments, conflictsWith: check.conflictsWith, reason, by, at: new Date().toISOString() };
    let open;
    updateItemState(root, id, (current) => {
      if (current.amendment?.status !== 'requested') return { ...current, amendment };
      open = current.amendment;
      return KEEP_STATE;
    });
    if (open !== undefined) return refuseOpen(open);
    logEvent(root, { type: 'amend-request', workItemId: id, ...amendment });
    print({ requested: true, amendment });
    return 0;
  },

  'amend-resolve'(root, options) {
    const id = workItem(options);
    const decision = required(options, 'decision');
    if (!SCOPE_DECISIONS.includes(decision)) throw new UsageError(`--decision must be one of ${SCOPE_DECISIONS.join(', ')}`);
    const by = required(options, 'by');
    if (decision === 'rejected') required(options, 'reason');
    const requireOpen = (record) => {
      if (record?.status !== 'requested') throw new UsageError(`${id} has no open amendment request`);
    };
    requireOpen(readItemState(root, id).amendment);
    const resolution = { decision, by, ...(options.reason ? { reason: options.reason } : {}), at: new Date().toISOString() };
    let open;
    let targets;
    updateItemState(root, id, (current) => {
      open = current.amendment;
      if (open?.status !== 'requested') return KEEP_STATE;
      targets = open.amendments.map((entry) => entry.target);
      const next = { ...current };
      delete next.amendment;
      if (decision === 'rejected') {
        next.needsUser = { by, reason: `amendment request for ${targets.join(', ')} rejected: ${options.reason}`, at: resolution.at };
      }
      return next;
    });
    requireOpen(open);
    logEvent(root, { type: 'amend-resolve', workItemId: id, targets, ...resolution });
    print({ resolved: true, request: open, ...resolution });
  },

  'merge-as-is'(root, options) {
    const id = workItem(options);
    const review = required(options, 'review');
    const findings = options.finding ?? [];
    if (findings.length === 0) throw new UsageError('missing --finding; name every open blocker and required finding of the review record, each with its own --finding');
    const reason = required(options, 'reason').trim();
    if (reason.length === 0) throw new UsageError('--reason must give the user\'s reason');
    const facts = reviewLimitState(root, id, options.primary !== undefined ? { primary: options.primary } : {});
    if (facts.problem) throw new Error(`${facts.problem}; nothing was recorded`);
    const problems = [];
    if (review !== facts.review) problems.push(`--review ${review} is not the latest review record of ${id}, ${facts.review}`);
    const accepted = [...new Set(findings)];
    const notOpen = accepted.filter((finding) => !facts.openFindings.includes(finding));
    if (notOpen.length > 0) problems.push(`not an open finding of ${facts.review}: ${notOpen.join(', ')}`);
    const unnamed = facts.blockingFindings.filter((finding) => !accepted.includes(finding));
    if (unnamed.length > 0) problems.push(`open blocker or required finding(s) of ${facts.review} not named with --finding: ${unnamed.join(', ')}`);
    if (problems.length > 0) throw new Error(`${problems.join('; ')}; nothing was recorded`);
    const decision = {
      workItemId: id, decidedBy: 'user', review: facts.review, round: facts.round, reviewBlob: facts.reviewBlob, reviewCommit: facts.reviewCommit ?? null,
      acceptedFindings: accepted, openFindings: facts.openFindings, reason, at: new Date().toISOString(),
    };
    updateItemState(root, id, (current) => ({ ...current, mergeAsIs: decision }));
    logEvent(root, { type: 'merge-as-is', ...decision });
    print(decision);
  },

  escalate(root, options) {
    const id = workItem(options);
    const point = required(options, 'point');
    if (!ESCALATION_POINTS.includes(point)) throw new UsageError(`--point must be one of ${ESCALATION_POINTS.join(', ')}`);
    const areas = [...new Set(options.area ?? [])];
    if (areas.length === 0) throw new UsageError('missing --area; name every escalation area the work item touches, each with its own --area ESCALATION-<n>');
    const invalid = areas.filter((area) => !ESCALATION_AREA.test(area));
    if (invalid.length > 0) throw new UsageError(`--area must be an escalation area identifier ESCALATION-<n>, not ${invalid.map((area) => `"${area}"`).join(', ')}`);
    const by = required(options, 'by');
    const reason = required(options, 'reason').trim();
    if (reason.length === 0) throw new UsageError('--reason must say why the work item touches the areas');
    const refuseOpen = (open) => {
      print({ escalated: false, reason: 'an escalation is already open for this work item; wait for the user\'s decision', open });
      return 2;
    };
    const earlier = readItemState(root, id).escalation;
    if (earlier) return refuseOpen(earlier);
    const escalation = { point, areas, by, reason, at: new Date().toISOString() };
    let open;
    updateItemState(root, id, (current) => {
      if (!current.escalation) return { ...current, escalation };
      open = current.escalation;
      return KEEP_STATE;
    });
    if (open !== undefined) return refuseOpen(open);
    logEvent(root, { type: 'escalate', workItemId: id, ...escalation });
    print(escalation);
  },

  'escalation-decide'(root, options) {
    const id = workItem(options);
    const decision = required(options, 'decision');
    if (!SCOPE_DECISIONS.includes(decision)) throw new UsageError('--decision must be approved or rejected');
    const decidedBy = required(options, 'by');
    const reason = required(options, 'reason').trim();
    if (reason.length === 0) throw new UsageError('--reason must give the user\'s reason');
    const requireOpen = (escalation) => {
      if (!escalation) throw new UsageError(`${id} has no open escalation to decide`);
    };
    requireOpen(readItemState(root, id).escalation);
    const at = new Date().toISOString();
    let record;
    updateItemState(root, id, (current) => {
      const { escalation: open, ...rest } = current;
      if (!open) return KEEP_STATE;
      record = {
        workItemId: id, point: open.point, areas: open.areas, escalatedBy: open.by, escalationReason: open.reason, escalatedAt: open.at,
        decision, decidedBy, reason, at,
      };
      const next = { ...rest, escalationDecisions: [...(Array.isArray(current.escalationDecisions) ? current.escalationDecisions : []), record] };
      // A rejection keeps the work item stopped until the user clears the flag.
      if (decision === 'rejected') {
        next.needsUser = { by: decidedBy, reason: `escalation at point ${open.point} (${open.areas.join(', ')}) rejected: ${reason}`, at };
      }
      return next;
    });
    requireOpen(record);
    logEvent(root, { type: 'escalation-decide', ...record });
    print(record);
  },

  'primary-gates'(root, options) {
    return runPrimaryGates(root, options, true);
  },

  'primary-gates-rerun'(root, options) {
    return runPrimaryGates(root, options, false);
  },

  // Starts the verification in a detached process of this script and returns at once; see the usage header.
  'primary-gates-verify'(root, options) {
    const branch = primaryBranch(root, options);
    const started = startPrimaryVerification(root, branch);
    if (!started) throw new Error(`the primary branch ${branch} does not exist; no verification was started and nothing was recorded`);
    print({ branch, commit: started.commit, started: true, pid: started.pid });
  },

  // Internal: what the detached process of primary-gates-verify runs.
  'primary-gates-verify-run'(root, options) {
    return runVerification(root, options);
  },

  // Read-only: no logEvent and no write.
  'primary-gates-check'(root, options) {
    const branch = primaryBranch(root, options);
    const tip = primaryTip(root, branch);
    if (!tip) throw new Error(`the primary branch ${branch} does not exist`);
    const signal = readMasterBroken(root, branch) ?? null;
    const id = options['work-item'] === undefined ? null : workItem(options);
    let admitted = null;
    if (id !== null) {
      const admission = readItemState(root, id).primaryGatesAdmission;
      admitted = signal !== null && admission?.branch === branch && admission?.commit === signal.tip;
    }
    print({ branch, tip, signal, workItem: id, admitted });
    return signal !== null && admitted !== true ? 3 : 0;
  },

  'primary-gates-admit'(root, options) {
    const id = workItem(options);
    const branch = primaryBranch(root, options);
    const tip = primaryTip(root, branch);
    if (!tip) throw new Error(`the primary branch ${branch} does not exist; nothing was recorded`);
    const recorded = readPrimaryGates(root, branch);
    if (recorded?.commit !== tip || recorded.passed !== false) {
      const found = recorded === undefined ? 'no result is recorded' : recorded.commit !== tip ? `the recorded result is for ${recorded.commit}` : 'the recorded result passed';
      throw new Error(`no failing gate result is recorded for the tip ${tip} of ${branch} (${found}); nothing holds the integration, so nothing was recorded`);
    }
    const primaryGatesAdmission = { branch, commit: tip, at: new Date().toISOString() };
    updateItemState(root, id, (current) => ({ ...current, primaryGatesAdmission }));
    logEvent(root, { type: 'primary-gates-admit', workItemId: id, ...primaryGatesAdmission });
    print({ workItemId: id, ...primaryGatesAdmission });
  },

  'primary-gates-show'(root, options) {
    const branch = primaryBranch(root, options);
    const tip = primaryTip(root, branch);
    if (!tip) throw new Error(`the primary branch ${branch} does not exist`);
    const result = readPrimaryGates(root, branch) ?? null;
    print({ branch, tip, current: result?.commit === tip, result });
  },

  // Writes nothing: no logEvent, and the configuration layer is a temporary directory outside the repository.
  validate(root, options) {
    const id = workItem(options);
    const args = [join(SDLC_ROOT, 'bin', 'cli.js'), 'work-item', 'validate', '--work-item', id, '--json'];
    const carried = isSdlcRepository(root) ? callerConfigLayer() : undefined;
    if (carried === undefined) return runPassingThrough(args, root, process.env);
    const layer = mkdtempSync(join(tmpdir(), 'sdlc-validate-config-'));
    try {
      writeJsonFile(join(layer, 'config.json'), { schema: SDLC_CONFIG_SCHEMA, ...carried, schemaRegistryRoot: root });
      return runPassingThrough(args, root, { ...process.env, SDLC_CONFIG: layer });
    } finally {
      rmSync(layer, { recursive: true, force: true });
    }
  },

  event(root, options) {
    const event = { type: required(options, 'type') };
    if (options['work-item']) event.workItemId = options['work-item'];
    if (options.agent) event.agent = options.agent;
    if (options.detail) event.detail = options.detail;
    logEvent(root, event);
  },

  // Read-only: no logEvent and no write, so the state directory and the transcripts stay as they are.
  usage(root, options) {
    const repository = mainWorkingTree(root);
    const transcripts = options.transcripts === undefined ? defaultTranscriptsDirectory(repository) : resolve(options.transcripts);
    if (!isDirectory(transcripts)) throw new UsageError(`transcripts directory does not exist: ${transcripts}`);
    const tiers = planningTiers(join(stateDirectory(root), 'events.jsonl'));
    print(usageReport(repository, runRecords(transcripts, repository), tiers));
  },

  // Read-only: no logEvent, no file and no directory; see the usage above.
  progress(root, options) {
    const { json, ...values } = options;
    const thresholds = { ...DEFAULT_THRESHOLDS };
    for (const [option, threshold] of Object.entries(PROGRESS_THRESHOLDS)) {
      if (values[option] !== undefined) thresholds[threshold] = integer(values, option);
    }
    const id = values['work-item'] === undefined ? null : workItem(values);
    const report = progressReport(root, { workItemId: id, thresholds });
    if (json) print(report);
    else console.log(progressText(report));
    return report.findings.length === 0 ? 0 : 1;
  },

  // Read-only: no logEvent, no file and no directory; see the usage above.
  'filing-target'(root) {
    const target = filingTarget(root);
    if (target.problem !== undefined) throw new Error(target.problem);
    print({ schema: FILING_TARGET_SCHEMA, ...target });
  },

  'steward-baseline'(root) {
    const file = stewardStateFile(root);
    const existing = readJsonFile(file);
    if (existing !== undefined) {
      print({ created: false, repository: root, covered: coveredList(file, existing).length });
      return;
    }
    const sdlc = isSdlcRepository(root);
    const carried = sdlc ? committedStewardState(sourceRepository(root).directory) : undefined;
    const covered = carried?.covered ?? [...classifyRepository(root).completed].sort();
    writeJsonFile(file, carried ?? (sdlc ? { reviewedAt: null, covered } : { covered }));
    const source = carried ? { carriedFrom: COMMITTED_STEWARD_STATE_PATH } : {};
    logEvent(root, { type: 'steward-baseline', covered: covered.length, ...source });
    print({ created: true, repository: root, covered: covered.length, file, ...source });
  },

  'steward-reviewed'(root, options) {
    const ids = options['work-item'] ?? [];
    if (ids.length === 0) throw new UsageError('missing --work-item; name every work item the review covered, each with its own --work-item');
    for (const id of ids) if (!WORK_ITEM_ID.test(id)) throw new UsageError(`"${id}" is not a work-item identifier`);
    const file = stewardStateFile(root);
    const existing = readJsonFile(file);
    if (existing === undefined) throw new Error(`no steward state at ${file}; run steward-baseline for this repository first`);
    const before = coveredList(file, existing);
    const added = [...new Set(ids)].filter((id) => !before.includes(id));
    const covered = [...before, ...added].sort();
    // The time of this review goes into the sdlc repository's state, which the steward cannot write itself.
    const now = new Date().toISOString();
    let recorded = null;
    if (isSdlcRepository(root)) {
      writeJsonFile(file, { ...existing, reviewedAt: now, covered });
      recorded = now;
    } else {
      writeJsonFile(file, { ...existing, covered });
      const home = sdlcStewardStateFile();
      const homeState = readJsonFile(home);
      // Only an existing state is updated: steward-baseline creates it, for the sdlc repository.
      if (typeof homeState === 'object' && homeState !== null && !Array.isArray(homeState)) {
        writeJsonFile(home, { ...homeState, reviewedAt: now });
        recorded = now;
      }
    }
    logEvent(root, { type: 'steward-reviewed', workItems: ids, added, reviewedAt: recorded });
    print({ repository: root, file, added, covered: covered.length, reviewedAt: recorded });
  },

  // Moves one draft of the main checkout's requires-approval/; see the usage above.
  request(root, options) {
    const { action, key } = options.request;
    if (!REQUEST_DRAFT_KEY.test(key)) throw new UsageError(`"${key}" is not a draft key: the file name of a draft without .md (letters, digits, ".", "_" and "-", starting with a letter or digit)`);
    const reason = action === 'reject' ? required(options, 'reason') : undefined;
    const source = join(requestDraftDirectory(root, 'requires-approval'), `${key}.md`);
    let isFile = false;
    try {
      isFile = lstatSync(source).isFile();
    } catch {
      // reported below
    }
    if (!isFile) throw new Error(`no draft ${key} awaits approval: ${source} does not exist`);
    const directory = requestDraftDirectory(root, REQUEST_ACTIONS[action]);
    const target = join(directory, `${key}.md`);
    if (exists(target)) throw new Error(`${target} already exists; nothing was moved`);
    mkdirSync(directory, { recursive: true });
    renameSync(source, target);
    if (reason !== undefined) writeFileSync(join(directory, `${key}.reason`), `${reason}\n`);
    const event = { type: action === 'approve' ? 'request-approved' : 'request-rejected', key, path: target, ...(reason !== undefined ? { reason } : {}) };
    logEvent(root, event);
    print({ [action === 'approve' ? 'approved' : 'rejected']: true, key, path: target, ...(reason !== undefined ? { reason } : {}) });
  },

  'stability-baseline'(root) {
    const file = stabilityCoveragePath(root);
    if (existsSync(file)) {
      print({ created: false, repository: root, covered: readStabilityCoverage(root)?.covered.length ?? null, file });
      return;
    }
    const record = { reviewedAt: null, covered: [...classifyRepository(root).completed].sort() };
    writeStabilityCoverage(root, record);
    logEvent(root, { type: 'stability-baseline', covered: record.covered.length });
    print({ created: true, repository: root, covered: record.covered.length, file });
  },

  'stability-reviewed'(root, options) {
    const ids = required(options, 'covered').split(',').map((id) => id.trim());
    const invalid = ids.filter((id) => !WORK_ITEM_ID.test(id));
    if (invalid.length > 0) throw new UsageError(`--covered entries that are not work-item identifiers: ${invalid.map((id) => `"${id}"`).join(', ')}`);
    const current = readStabilityCoverage(root);
    if (!current) throw new UsageError(`no stability-improver coverage record at ${stabilityCoveragePath(root)}; run stability-baseline first`);
    const record = { ...current, reviewedAt: new Date().toISOString(), covered: [...new Set([...current.covered, ...ids])].sort() };
    writeStabilityCoverage(root, record);
    logEvent(root, { type: 'stability-reviewed', covered: ids });
    print(record);
  },
};

/**
 * Run one command line (the arguments after the script's path) and return its exit status. The command prints with
 * console.log, and a failure prints one line with console.error and is status 1.
 */
export async function runCommandLine(argv) {
  const [name, ...rest] = argv;
  try {
    if (!name || !(name in commands)) throw new UsageError(`unknown command "${name ?? ''}"; expected one of ${Object.keys(commands).join(', ')}`);
    let options;
    if (name === 'request') {
      const { action, key, options: parsed } = requestArguments(rest);
      options = { ...parsed, request: { action, key } };
    } else {
      // `--json` of `progress` takes no value; every other command's options each take one. Only `progress` has a list
      // of the options it accepts.
      options = name === 'progress' ? parse(rest, undefined, new Set(['json']), PROGRESS_OPTIONS) : parse(rest, REPEATABLE_FOR[name]);
    }
    const start = options.repository ?? process.cwd();
    const root = repositoryRoot(start);
    if (!root) throw new UsageError(`not inside a Git repository: ${start}`);
    delete options.repository;
    // gate-run, primary-gates and primary-gates-rerun are the asynchronous commands: they wait for a turn.
    return (await withCommonDirectoryMemo(() => commands[name](root, options))) ?? 0;
  } catch (error) {
    console.error(`sdlc-orchestrator-state: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runCommandLine(process.argv.slice(2));
}
