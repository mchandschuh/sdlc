# Let concurrent work items trace changes to a shared pinned-list test

## Observed need

Review of WI-0044 (round 1, branch WI-0044-work-item-summary at 95050dd) found that three open
work items each put their own trace marker on the same existing test:

- `tests/command-discovery.test.ts`, test `enumerates current command modules deterministically`,
  pins the exact list of command modules. Every work item that adds a command must add one entry to
  that list.
- The implementer rules require every test a work item adds or modifies to carry exactly one
  `// SDLC-TEST-CASE: <id>` marker naming a case of that work item's strategy, with the id in the
  title.
- WI-0044 (`WI-0044-10000000_TC-COMMAND-DISCOVERY`), WI-0045 (`WI-0045-10000000_TC-COMMAND-DISCOVERY`),
  and WI-0051 (`WI-0051-10000000_TC-COMMAND-DISCOVERY`) each added a strategy case and placed its marker
  directly above this test on their branches, and each renamed the test title to their own id.

A test can carry only one marker, so whichever of these lands second conflicts on the marker line, the
title, and adjacent list lines. Resolving the conflict either drops one work item's marker (its required
executable test case then has no marker on master, which `sdlc hook precommit testCase` would block in a
normal commit but does not check in a conflicted merge commit), or splits the test. The same will happen
for every future command and for any other shared pinned-list test.

## Request

Define how a work item traces a change to a shared test that another work item already owns or will
modify, so that concurrent work items extending the same pinned list do not collide on a single marker.
Possible directions (for planning to decide): allow pinned-list updates without a new marker when the
work item's own tests prove the behavior; split the pinned-list test so each command has its own
assertion; or derive the expected list so adding a command needs no test edit. Update the implementer
guidance and, if needed, the precommit trace rules accordingly.
