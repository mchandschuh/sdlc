---
title: "Command first: behavior in the sdlc repository is an sdlc or sdlc-dev command; a new script needs a recorded exception and an existing script changes only after its migration"
priority: urgent
authoredBy: repository owner
fromRepository: sdlc
---


## Observed need

Repository: sdlc, master `41b391710`, checked 2026-12-29.

- WI-0291 reviewed every script and recommended a command for ten of them. Its README says: "They recommend only: no script,
  command, schema, hook, agent definition or test was changed". WI-0292 wrote 13 request drafts from it; none is filed. No
  rule came out of either work item, and `SKILL.md`, the agent definitions and `.docs/` hold none.
- Since WI-0291 (2026-12-03), two more scripts were merged, both on 2026-12-29:
  - `.claude/scripts/sdlc-questions.mjs` (WI-0200). The request was titled "Script to poll human-questions for human operator
    to monitor". The plan followed the word: its non-goal `no-command-or-schema-change` forbids writes to `src/`.
  - `.claude/scripts/sdlc-orchestrator-progress.mjs` (WI-0349). The request, written by an agent, asked for "An orchestrator
    state command (the plan chooses the name, for example `STATE progress [--work-item <ID>] [--json]`)".
- In both cases the script was chosen in the request, and no later stage questioned it. The planner plans what the request
  names, and the strategy reviewer and the reviewer have no rule to check it against.
- Four open work items add further script files: WI-0342 (`.claude/scripts/sdlc-unattended-dispatcher.mjs`), WI-0344
  (`scripts/prove-bundle.mjs`), WI-0346 (`.claude/scripts/sdlc-sandbox.mjs`) and WI-0364 (`scripts/build-release-files.mjs`).
  About 20 more open work items change existing scripts; nine of them change the state script
  (`.claude/scripts/sdlc-orchestrator-state.mjs`, 2797 lines). These work items complete as planned. The scripts they add
  or change are moved by separate migration work items afterwards.
- `sdlc-steward.md` lets the steward write under `.claude/scripts/` directly, so a new script can appear with no request,
  plan or review.
- The sdlc repository has no `.docs/repository-guidelines.md` on master, so no scope clause is named. `acceptance` is `off`
  (`config/defaults.json`), so no request is checked against guidelines today.

## Required behavior

### The rule

- New behavior in the sdlc repository is a command:
  - an `sdlc` command, when it is used in any repository that sdlc is installed into;
  - an `sdlc-dev` command, when it is only for developing the sdlc repository and has no use in a repository that sdlc is
    installed into.
- A new script file is allowed only with an exception that the plan records. The one accepted kind of reason is that the file
  must run before or without the CLI, as the installer does. "The request says script", "it is quicker" and "the neighboring
  code is a script" are not reasons.
- An exception names the file, the reason, and why no command can do the job. It is recorded in the work item's plan and in
  the list of allowed script files (below), in the same change.
- A library module with no command-line entry is not a way around the rule: new logic goes into package code under `src/`.
- Existing scripts are phased out by migration work items. Each script has exactly one migration work item,
  and the migrations run one at a time.
- A work item the rule binds (see "Which work items the rule binds") does not change an existing script that has no
  exception. It depends on that script's migration work item and makes its change in the command. When no migration work
  item exists for the script yet, the planner queues a request draft for one and makes its own work item depend on it.
- A migration moves the code into package code under `src/`, reached as an `sdlc` or `sdlc-dev` command, and removes the
  script's copy of that code. A script that only forwards to the command may remain while another script still calls it by
  path; the plan names the migration that removes it. Agent definitions, the agent guard's rules, `SKILL.md` and tests that
  name the old form change in the same work item. A migration changes no behavior.
- The exceptions that exist when this work item is planned are the files that run before or without the CLI: the installer,
  the bootstrap template, the init templates and `init.mjs`, the shim and the bundle builder. The plan lists them by path
  with the reason for each. A change to a script that holds an exception needs no migration. The agent guard is decided by
  its own migration work item: WI-0291 records that it runs before every tool call and that the cost of running it through
  the shim "has not been measured".
- Three files are neither exceptions nor moved to a command, and the plan lists them as awaiting removal with the work item
  that removes each: the libraries `.claude/scripts/sdlc-configuration.mjs` and `.claude/scripts/sdlc-orchestrator-lib.mjs`
  (their code moves into the package with the first migration; the files go when no script loads them) and
  `scripts/repository-entry.mjs` (the legacy layout, WI-0291 row `no change`).

### Which work items the rule binds

- The rule binds a work item whose plan lands on the primary branch after this work item is complete. One event decides it:
  the merge of the planning branch.
- It does not bind a work item whose plan landed earlier, whether or not its implementation has begun. Such a work item
  keeps its plan, including a script file it adds or changes, and no check of this work item fails it. On 2026-12-29 four
  of them add script files: WI-0342 (`.claude/scripts/sdlc-unattended-dispatcher.mjs`), WI-0344 (`scripts/prove-bundle.mjs`),
  WI-0346 (`.claude/scripts/sdlc-sandbox.mjs`) and WI-0364 (`scripts/build-release-files.mjs`, `scripts/release-files/`).
- It does not bind the release series, whenever its plans land: WI-0366 and every work item it depends on, directly or
  through others. On 2026-12-29 the ones not complete are WI-0217, WI-0218, WI-0338, WI-0340, WI-0341, WI-0343, WI-0353,
  WI-0354, WI-0357, WI-0358, WI-0359, WI-0360, WI-0361, WI-0364 and WI-0366. The first migration depends on WI-0366, so a
  release work item that had to wait for a migration could never start.
- Script files that an unbound work item adds are migrated afterwards by their own migration work items.

### Where the rule is stated and applied

- **Repository guidelines.** `.docs/repository-guidelines.md` is created for the sdlc repository and holds the rule as a
  constraint clause. It passes `sdlc guidelines validate`. The other sections may be minimal; the owner fills them later.
- **`SKILL.md`.** One section states the rule, the test that separates `sdlc` from `sdlc-dev`, the exception and how it is
  recorded. The statement that agents working in another repository read must not tell them to use `sdlc-dev`.
- **Planner.** The planner reads the constraint clauses of the repository it plans in and carries them into the plan. A word
  such as "script" in a request names an outcome, not a form. When a constraint decides the form, the plan follows the
  constraint and says so in its decisions.
- **Strategy reviewer.** For a work item the rule binds, a plan that adds a script file without a recorded exception, or
  that changes an unmigrated script, gets the verdict `revise`, with a finding that names the constraint.
- **Reviewer.** For a work item the rule binds, a change that adds a script file the plan did not record as an exception is
  a high-priority finding. For any other work item it is no finding.
- **Request drafts.** Every agent definition that writes request drafts for the sdlc repository says that a draft names the
  command it needs, not a script and not a new subcommand of the state script.
- **Steward.** The steward no longer creates files under `.claude/scripts/` or `.claude/hooks/`. It may still edit existing
  ones. New behavior it wants becomes a request draft.
- **A test.** One test holds the list of script files that are allowed to exist under `scripts/`, `.claude/scripts/` and
  `.claude/hooks/`, each with its reason. A file that is not on the list fails `yarn test`, and the failure message names this
  rule and how to record an exception. The list starts as the files on master when the
  work item is planned, plus the script files that the unbound work items above add, each marked as awaiting migration.
  After that an entry is added only with a recorded exception or for an unbound work item, and a migration removes its
  entry. The test never fails a work item the rule does not bind.

The agent definitions ship in every bundle, so their wording is general (constraints of the repository at hand). The
command-first clause itself is in the sdlc repository's guidelines only.

## Scope limits and choices for the plan

- Does not create the `sdlc-dev` CLI. A separate request does; this work item names `sdlc-dev` as the destination either way.
- Does not itself move any script to a command. The migration work items are filed separately.
- Does not change any other work item, its plan or its dependencies.
- Does not turn `acceptance` on. When it is turned on later, the constraint clause applies at acceptance with no further work.
- No Git hook is added. The test is the only automated check; a hook, if wanted, is a later work item after the test has run
  across several merged work items.
- The plan decides whether `.claude/hooks/` belongs in the test's list, and whether the planner reads constraints through
  `sdlc guidelines show --all --json` or another way.
- The plan decides whether to also declare `scripts/` and `.claude/scripts/` as an escalation area. Stated trade-off: about
  23 open work items edit existing scripts, and each would then stop for the owner.
