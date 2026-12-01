# Implementation plan

The acceptance stage designed in [stage.md](stage.md) and
[guidelines.md](guidelines.md) is built by the eight work items below, in
implementation order. Each is filed as its own request, references these
documents, and is to stay medium-size. Back to the
[entry document](README.md).

## What medium size means here

A plan entry is medium-size when its work item:

- fits the sdlc-planner's `moderate` budget: **at most 6 requirements and 15
  test cases**, also when the planner classifies it `high` because it changes
  a schema, a Git hook or the agent guard;
- delivers one capability (a record format, a command or a pair of sibling
  commands, a dispatch stage, or an agent role) together with the places that
  must change for that capability to hold, such as its schema, the parser and
  its copy in the dispatch preview, both dispatch classifiers, the planner
  precondition, a pre-commit check, the agent guard, help files, tests and
  SKILL.md text; and
- can be reviewed as one change.

Each filed request says so, and says that when planning finds the entry
larger, the planner splits it into additional work items instead of
producing a large one.

## Order and dependencies

| Entry | Title | Depends on | Work item |
| --- | --- | --- | --- |
| 1 | Repository guidelines file format and `sdlc guidelines validate` | none | pending filing |
| 2 | `sdlc guidelines show` | 1 | pending filing |
| 3 | The acceptance decision in the request front matter | WI-0143 | pending filing |
| 4 | `sdlc work-item accept` and `sdlc work-item reject` | 1, 3 | pending filing |
| 5 | The `accept` dispatch stage and the `acceptance` setting | 3 | pending filing |
| 6 | The `sdlc-request-acceptor` agent | 2, 4, 5 | pending filing |
| 7 | Reconsidering decisions after the guidelines change | 1, 3, 4 | pending filing |
| 8 | Requesters read the guidelines before they write a request | 2 | pending filing |

No entry depends on a later one. Entries 1 and 3 can be implemented in
parallel; entry 3 waits for WI-0143, whose front-matter `status` key and
`withdrawn` handling change the same functions.

## How the entries are filed

No sdlc agent runs `sdlc work-item new` (WI-0232). Each entry was therefore
queued as a request draft in
`.claude/.scratch/sdlc-work-item-new/requires-approval/` of the main checkout,
under the draft key given with the entry. When the user approves a draft, the
request filer files it with `sdlc work-item new`; its commit has the subject
`WI-####: request: <title>`, adds only the work item's `work-item-request.md`,
and carries the line `Request-Draft: <key>`, so
`git log <primary> --grep 'Request-Draft: <key>'` finds the identifier. The
identifier then replaces "pending filing" in the table above and in the entry.

## Entries

Every entry's work item is not to be planned before WI-0154 is complete, so
that these documents are on the primary branch when it is planned.

### 1. Repository guidelines file format and `sdlc guidelines validate`

- **Delivers:** the format of `.docs/repository-guidelines.md` as defined in
  [guidelines.md](guidelines.md) (front matter `version`, `updated`, `owner`;
  the fixed sections; clause identifiers `SCOPE-n`, `BOUND-n`,
  `CONSTRAINT-n`, `ROADMAP-n`, unique and in their sections); a JSON Schema
  for the front matter; a parser in `src/core/` that returns the clauses by
  kind and the roadmap by section; a new `sdlc guidelines validate
  [--file <path>] [--json]` command that validates the file on the primary
  branch, or a given file, with its help metadata, golden help file and
  characterization rows; a pre-commit hook check that refuses a staged
  `.docs/repository-guidelines.md` that does not validate; SKILL.md text.
- **Depends on:** none.
- **Work item:** pending filing, draft `WI-0154-acceptance-1-guidelines-format`.

### 2. `sdlc guidelines show`

- **Delivers:** `sdlc guidelines show [--future | --all | --history] [--json]`
  as described in [guidelines.md](guidelines.md), "How you determine the
  current and the future vision and roadmap": reads the file from the primary
  branch's committed tree; the default prints the version, owner, `updated`,
  `Vision / Now`, scope, bounds, constraints and `Roadmap / Now`; `--future`
  prints `Vision / Direction` and `Roadmap / Next`, `Later` and
  `Not planned`; `--all` prints everything; `--history` prints the change log
  and the commits that changed the file on the primary branch; a
  `cli-guidelines-show/v1` JSON response; a clear message and exit status 1
  when the file is missing or invalid; works with `sdlc --repository <name>`;
  help, golden help file, characterization rows and SKILL.md text.
- **Depends on:** entry 1.
- **Work item:** pending filing, draft `WI-0154-acceptance-2-guidelines-show`.

### 3. The acceptance decision in the request front matter

- **Delivers:** the optional `acceptance` mapping of
  [stage.md](stage.md), "The decision record" (`decision`, `reason`,
  `clauses`, `guidelinesVersion`, `decidedBy`, `decidedAt`), in the
  work-item-request/v1 schema and in `parseRequestDocument`, and in the copy
  of the request rule in `.claude/scripts/sdlc-dispatch-preview.mjs`;
  `sdlc work-item list` shows `accepted` and `rejected` for a request-only
  work item and accepts them in `--status`; `sdlc work-item summary` shows the
  decision; `sdlc work-item new edit` keeps the mapping byte for byte;
  `sdlc work-item next` passes over a rejected request; a rejected request
  never satisfies `dependsOn` (in `work-item next` and in both dispatch
  classifiers, which name the rejected request in the blocking reason).
  Recording a decision (entry 4) and the dispatch stage (entry 5) are not part
  of it.
- **Depends on:** WI-0143 (front-matter `status` and `withdrawn`).
- **Work item:** pending filing, draft `WI-0154-acceptance-3-decision-record`.

### 4. `sdlc work-item accept` and `sdlc work-item reject`

- **Delivers:** the two commands of [stage.md](stage.md), "The commands":
  one commit on the primary branch that changes only the request, with the
  subjects `<ID>: request(accept): <title>` and `<ID>: request(reject):
  <title>` and the reason as the commit body; `--reason` required; `--clause`
  checked against the guidelines on the primary branch and
  `guidelinesVersion` taken from them (`null` without a file); `--by`
  defaulting to Git `user.name`; the refusals listed there; `changed: false`
  for a repeated identical decision; replacing a decision; legacy `# Title`
  conversion as in WI-0143's `work-item withdraw`; compare-and-swap and rollback as in
  `work-item new edit`; JSON reports; the agent guard treats both commands as
  commands that change repository state; help, golden help files,
  characterization rows and SKILL.md text. `reconsider` is entry 7.
- **Depends on:** entry 1, entry 3.
- **Work item:** pending filing, draft `WI-0154-acceptance-4-accept-reject-commands`.

### 5. The `accept` dispatch stage and the `acceptance` setting

- **Delivers:** the orchestrator configuration key `acceptance` (`"off"`
  default, `"on"`) in both configuration files' rules and `--print-config`;
  the stage `accept` in `src/core/work-item-dispatch.ts` and
  `.claude/scripts/sdlc-dispatch-preview.mjs`, classified as in the table of
  [stage.md](stage.md), "How dispatch orders the stage" (rejected: `other`;
  accepted: as today; no decision with the stage on: `accept`, or `blocked`
  without valid guidelines; a planning branch with planning commits counts as
  accepted), placed before `plan` in the start order; the sdlc-planner
  precondition refuses a rejected request, and, with the stage on, a request
  without a decision; the pre-commit hook refuses a commit that adds
  `work-item.json` to a work item whose request is rejected; SKILL.md text for
  the stage. Starting an agent for `accept` is entry 6.
- **Depends on:** entry 3.
- **Work item:** pending filing, draft `WI-0154-acceptance-5-dispatch-accept-stage`.

### 6. The `sdlc-request-acceptor` agent

- **Delivers:** `.claude/agents/sdlc-request-acceptor.md`, which, for one
  request in stage `accept`, reads the request with `sdlc work-item summary`
  and the guidelines with `sdlc guidelines show --all --json`, applies the
  check of [stage.md](stage.md), "The check", and records the decision with
  `sdlc work-item accept` or `reject --by sdlc-request-acceptor`, holding the
  main-checkout lock around the command, or, when undecided, records nothing
  and flags the work item with one question for the owner; a
  `request-acceptor` role in the agent guard that may run only those two
  commands, the lock and the flag, and changes no file; the dispatcher
  definition starts it for `accept` with the cap `caps.requestAcceptor`
  (default 1); SKILL.md and the agent list of the installer documentation.
- **Depends on:** entry 2, entry 4, entry 5.
- **Work item:** pending filing, draft `WI-0154-acceptance-6-request-acceptor-agent`.

### 7. Reconsidering decisions after the guidelines change

- **Delivers:** `sdlc work-item reconsider --work-item <ID> [--reason <text>]
  [--json]`, which removes the `acceptance` mapping in one commit with the
  subject `<ID>: request(reconsider): <title>`, with the refusals, the
  compare-and-swap, the rollback and the guard treatment of entry 4; and
  `sdlc work-item list --stale-decisions`, which keeps only rejected requests
  whose `guidelinesVersion` is lower than the `version` of the guidelines on
  the primary branch ([guidelines.md](guidelines.md), "How you evolve them");
  help, golden help files, characterization rows and SKILL.md text.
- **Depends on:** entry 1, entry 3, entry 4.
- **Work item:** pending filing, draft `WI-0154-acceptance-7-reconsider-decisions`.

### 8. Requesters read the guidelines before they write a request

- **Delivers:** the request-draft instructions of every sdlc agent definition
  that writes drafts ("When you cannot finish" and the steward's proposals)
  and SKILL.md section 3.1 tell the requester to read the target repository's
  guidelines with `sdlc --repository <name> guidelines show` first, and to
  name in the draft the scope clause the request falls under, or say that none
  does and why the request should still be accepted
  ([stage.md](stage.md), "Communicating a decision to the requester"); a
  repository without a guidelines file is handled by saying so in the draft.
- **Depends on:** entry 2.
- **Work item:** pending filing, draft `WI-0154-acceptance-8-requesters-read-guidelines`.

## Coverage of the design

| Part of the design | Entry |
| --- | --- |
| Guidelines file: location, front matter, sections, clauses, validation, pre-commit check | 1 |
| Reading the current and future vision and roadmap, the history; reading another repository's guidelines | 2 |
| Decision record in the request; `accepted` and `rejected` in `list`, `summary`, `new edit`; rejected skipped by `next` and never satisfying `dependsOn` | 3 |
| Recording a decision: `accept`, `reject`, clause check, guidelines version, owner override, guard | 4 |
| The `accept` stage, the `acceptance` setting, missing guidelines, turning the stage on, start order, rejected never planned (classification, planner precondition, pre-commit hook) | 5 |
| Who checks under the orchestrator, the check rules, undecided requests sent to the owner, the cap | 6 |
| Changing a decision after the guidelines change: `reconsider`, `--stale-decisions` | 7 |
| Communicating the guidelines to requesters before they ask | 8 |
| Communicating a decision to the requester (`summary`, `list`, cited clauses) | 2, 3 |
| Writing and maintaining the guidelines of a repository | The owner, with the template; not a work item, because it is the owner's decision |

## Covered by existing work items

No open work item delivers any entry. Related open work items, which these
entries build on or sit next to, are named rather than duplicated:

- WI-0143 (`withdraw` and `withdrawn`): entry 3 builds on its front-matter
  `status` key; withdrawing stays its command.
- WI-0135 (`abandon`): stopping accepted work after planning stays its
  command.
- WI-0182 (roadmaps under `.docs/roadmaps/`): roadmap clauses link to its
  phases instead of copying them.
- WI-0123 and WI-0206 (human-questions inbox): the acceptor asks through
  `needs-user` until the inbox exists.
