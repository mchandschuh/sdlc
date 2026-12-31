---
title: Add and remove dependsOn entries of a planned or started work item with a command
priority: medium
authoredBy: repository owner
fromRepository: sdlc
---


The repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md does not exist in the
committed tree of branch master`), so no scope clause is named. The request should still be accepted because a finding
during implementation that needs another work item first has no supported way into the record today.

## Observed need

Repository: sdlc, master `1d3a144b7`, CLI 0.22.0 of the checkout, checked 2026-12-31.

- WI-0346 is `active` with `dependsOn: [WI-0321]`. Its implementation found two tests that need work items of their
  own. The owner asked to make WI-0346 depend on them, and no command can.
- `sdlc work-item new edit --add-dependency` edits a request-only work item only; SKILL.md section 3.1 says a work item
  "with `work-item.json` on `master`, is refused". `node ./bin/cli.js work-item --help` lists no other command that
  writes `dependsOn` (`update-dependents` rebuilds the reverse map from it).
- An amendment request (`STATE amend-request`) replaces the wording of requirements, acceptance criteria and test
  cases only.
- SKILL.md section 5: "An entry naming a missing or request-only work item is an unresolved target finding", which
  makes the work item invalid. A work item found during implementation is request-only when the dependency is needed,
  so even a hand edit cannot be committed until that item is planned.
- For a work item whose context branch has commits, the dispatch classification holds it for an incomplete dependency
  only in stage `rework` (`src/core/work-item-dispatch-agents.ts`, line 2123: `classified.stage === 'rework' &&
  incomplete.length > 0`). A dependency added after the start would not stop `resume`, `review` or `integrate`.

## Required behavior

- A command adds and removes `dependsOn` entries of a work item that has a `work-item.json` and is not `complete`,
  `withdrawn` or `abandoned`. It takes the forms `--depends-on` takes (a bare identifier, a global reference,
  `<name>/<WI>`) and applies the existing checks: the work item itself, a duplicate, and a cycle are refused.
- It writes the record on the primary branch and, when the context branch exists, there too, both or neither, as
  `work-item update-priority` does, with one commit on each branch whose record changes, and brings the checkouts in
  line. It never writes a planning branch. It rebuilds `.docs/work-item-dependents.json` in the same primary-branch
  commit. A reason is required and is the commit body.
- The named work item may still be request-only. `work-item validate` and the pre-commit hook do not fail the
  dependent work item for that entry; the plan says how (for example a `pending` reference, as for a repository that
  is not available). A work item that exists nowhere on the primary branch is still refused.
- While an entry is not `complete`, the dispatch classification and `work-item next` start no agent for the dependent
  work item in any stage, `resume`, `review` and `integrate` included, and the merge train and the integrator do not
  merge it. Its reason names the entries. An agent that holds a claim when the entry is added finishes its run.
- Removing an entry ends the wait. A removed entry that was the last one drops the key, as in a request.
- The plan says who may run the command. The agent guard treats it as a change to repository state, and an
  implementer that finds the need still writes a request draft for the new work item; it does not file it.
- SKILL.md describes the command and the changed holding rule; the help and golden help files follow the command
  help standard.

## Scope limits

- No change to how `dependsOn` is written at planning, and none to `work-item new edit`.
- No automatic dependency: nothing adds an entry from a request draft, a flag or a finding.
- A dependency that can only complete after the dependent work item changes (a test of its unmerged branch that fails)
  is a deadlock this command does not detect; SKILL.md says so and names removing the entry as the way out.
- No change to dependencies between tasks of one work item.
