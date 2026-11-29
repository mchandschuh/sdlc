# Human-questions inbox: design

Written for WI-0123. This document plans; it implements nothing. It changes no command, schema, hook, agent
definition, guard or orchestrator script, it creates no `.docs/human-questions/` directory or entry, and it
does not change how questions are asked today. The work items that would build the design are proposed in
"Proposed implementation work items" at the end; none of them is filed by this document.

## Why

The dispatcher (`sdlc-claude-entry`) asks the user with `AskUserQuestion`, which blocks its session: while a
question is open, no agent completion is processed and no agent is started. From 2026-11-29T01:07:25Z to
02:12:07Z six questions were open for 1,181 of 3,882 seconds (30 %), and completions queued behind them (the
request of WI-0123 and the process review of 2026-11-29, third review, issue 7). Later reviews of the same
date recorded the same stop (questions held the dispatcher for 32 of 69 minutes in the ninth review).

Two more gaps come from the same root:

- An answer often names a step that no agent may carry out, so the user does it by hand: "merge as is" for
  WI-0051 and WI-0050, "close as duplicate" for WI-0075, and "commit the staged strategy-review record" for
  WI-0084 (third review, issue 1).
- An answer given in the dispatcher's conversation has no record that an agent can read. A later planner
  searched session transcripts for one (eighth review, issue 8).

## What exists today

- An agent that needs the user runs `STATE flag --work-item <ID> --by <agent> --reason <text>` (the
  orchestrator state script). The flag is kept in the work item's orchestrator state in the Git common
  directory, not in any committed record.
- The dispatch classification (today the interim script `.claude/scripts/sdlc-dispatch-preview.mjs`, which
  WI-0119 plans to replace with an sdlc command; this document says "the dispatch classification" for
  either) lists a flagged item with stage `needs-user`. It also gives `needs-user` to a review or strategy
  round past its limit, a record that is not valid JSON, a scope request without a branch, and stale claims
  and locks (in `attention`).
- The dispatcher asks about every `needs-user` entry with `AskUserQuestion` and carries out an answer only
  with four state-script commands (`release`, `unlock`, `clear --key needs-user`, `clear --key planning`).
  Anything else "is the user's to do".
- The steward writes proposals that need the user's approval into its process-review record and files
  requests for observed needs with `sdlc work-item new`.

## Principles

1. Asking never waits. An agent or the dispatcher writes a question and goes on; nobody holds a session
   open for an answer.
2. A question holds only the work items it names. Every other work item, and every agent completion, is
   processed as if the question did not exist.
3. Questions and answers are committed records. Anyone can read them later, from any worktree, without a
   session transcript.
4. Every answer has an executor: the agent or command that carries it out, chosen from a closed list, or the
   user. An answer that names no executor stays with the user, visibly.
5. The executor is told the answer by the records the dispatch classification already reads, never by
   memory of a conversation.

## The inbox

### Where the entries live

The inbox is the directory `.docs/human-questions/` on the primary branch (`main` or `master`, as
`work-item new` chooses it). Entries are committed there by the inbox write commands (see "Commands"), which
use the commit path of `sdlc work-item new`: they read the primary branch tip, build the commit with an
isolated index, and move the branch with a compare-and-swap on the tip they read. A moved tip is retried up to
three times by re-reading; after that the command fails and changes nothing.

Where they run:

- That commit path (`commitToBranch` in `src/git/git.ts`) refuses a branch that is checked out in a worktree
  other than the one it runs in, which is why agents file requests with `(cd <main checkout> && sdlc work-item
  new ...)`. The primary branch is checked out in the main checkout, so the write commands do the same
  themselves: whatever directory they are started from, they find the main checkout (the first entry of
  `git worktree list`), write the entry file there, and commit from there. An agent may therefore run them
  from its own worktree. In the main checkout only the entry's path changes, in the working tree and the
  index, as it does for a request; every other checkout and worktree is left alone.
- They change the main checkout, so they take the orchestrator's `main-checkout` lock for the seconds they
  write, the lock that `sdlc work-item start` and steward filings hold today, and release it before they
  exit. When another holder has it, they write nothing and exit 2 with one line naming the holder. An
  agent then waits and retries, as the implementer does for `work-item start` (20 seconds, up to 10 times).
  The dispatcher never waits: it goes on with its cycle, and the `ask` or `carryOut` entry is listed again
  in the next one. The user simply runs the command again.

Every command and the dispatch classification read entries from the primary branch's committed tree, never
from a working tree, so an agent in any worktree sees the same inbox.

Alternatives considered:

- Orchestrator state in the Git common directory (where flags live today). It needs no commit, but it is not
  part of the history, it is not in `.docs/human-questions/` as the user asked, and a decision kept there is
  lost when the state is cleared; that is the gap of the eighth review, issue 8.
- A separate ref holding only the inbox. It avoids commits on the primary branch, but nothing else in sdlc
  reads such a ref, and the entries would not be visible where the user reads the repository.

### Layout

```text
.docs/human-questions/
  HQ-0001.json
  HQ-0002.json
  ...
```

- One file per question, named `<question id>.json`. The id is `HQ-` and a number of at least four digits,
  allocated as `work-item new` allocates `WI-####`: one more than the highest id on the primary branch tip.
  The compare-and-swap makes two concurrent askers end with different ids, because the second one re-reads.
- No subdirectories and no index file: `sdlc question list` builds the list. The state is a field in the
  entry, so a question never moves or changes its name.
- Entries are never deleted or renamed. A question that no longer applies is `withdrawn`.
- Each entry validates against a new schema, `https://schemas.handschuh.dev/sdlc/human-question/v1`
  (`schemas/human-question/v1/human-question.schema.json`), a closed JSON object.

### One entry

| Field | Content |
| --- | --- |
| `schema` | `https://schemas.handschuh.dev/sdlc/human-question/v1`. |
| `questionId` | The id, equal to the file name without `.json`. |
| `state` | `open`, `answered`, `resolved` or `withdrawn` (see "States"). |
| `title` | One line that states the question. |
| `text` | The question in Markdown: what happened, what is needed, and the evidence (commits, records, events). |
| `options` | One or more choices (see below). |
| `allowOther` | `true` when the user may answer with free text instead of an option. |
| `otherAction` | The action of a free-text answer, from the action kinds below; required when `allowOther` is `true`. |
| `recommendation` | Optional: `{ "optionId", "reason" }`, the asker's recommended option and why. |
| `origin` | Where the question came from (see below). |
| `blocks` | The work-item ids the question holds while it is open; an empty array when it holds none. |
| `key` | Optional deduplication key, for example `needs-user:WI-0051:review-round-limit:3`. At most one question with a given key is `open` or `answered`. |
| `answer` | `null` until answered; then the answer (see below). |
| `resolution` | `null` until resolved; then `{ "by", "at", "outcome" }`: who carried out the answer, when, and what was done (for example the commit or the state-script command). |
| `withdrawal` | `null` unless withdrawn; then `{ "by", "at", "reason" }`. |

`options` is an array of objects, each with:

- `id`: one capital letter, `A`, `B`, ... in order;
- `label`: one line;
- `description`: optional Markdown;
- `action`: what carrying out this option means, `{ "kind": <action kind>, ... }` with the parameters of
  that kind (see "Answers that require an action").

`origin` has six fields, all required, with `null` where a value does not apply:

| Field | Content | When it does not apply |
| --- | --- | --- |
| `agent` | The agent definition that asked: `sdlc-planner`, `sdlc-strategy-reviewer`, `sdlc-implementer`, `sdlc-reviewer`, `sdlc-scope-request-reviewer`, `sdlc-integrator`, `sdlc-steward`, or `sdlc-claude-entry` for the dispatcher. | Always present. |
| `stage` | The dispatch stage the asker was started for (`plan`, `plan-revise`, `strategy-review`, `implement`, `resume`, `rework`, `review`, `scope-request-review`, `integrate`, `plan-integrate`, `steward`). For a question the dispatcher asks about a work item, the stage the classification reported for it, `needs-user` included; for one about a lock or a claim, `dispatch`. | Always present. |
| `round` | The round from the asker's prompt (`Round:`), or the round of the classification entry the dispatcher asks about. | `null` when the stage has no round. |
| `workItemId` | The work item the question is about. | `null` for a question about no work item: a lock, a claim of the steward, a steward proposal. |
| `priority` | `urgent`, `high`, `medium`, `low` or `nit`: the asker's `--priority`, else the work item's priority on the primary branch (from `work-item.json` or the request front matter). | `medium` when there is no work item and none is given. |
| `askedAt` | ISO 8601 UTC time at which the ask command wrote the entry. | Always present. |

`answer` is `{ "optionId", "text", "action", "by", "via", "answeredAt" }`:

- `optionId`: the chosen option, or `null` for a free-text answer;
- `text`: the user's words, required for a free-text answer and optional with an option;
- `action`: the action of the chosen option, or `otherAction` for a free-text answer, copied so the entry
  says by itself what has to happen;
- `by`: always `user`;
- `via`: `cli` when the user ran `sdlc question answer`, `dispatcher` when the dispatcher recorded an answer
  the user wrote in its session;
- `answeredAt`: ISO 8601 UTC time at which the answer was written.

An example, as it would look after the user answered (shown here only; this document creates no entry):

```json
{
  "schema": "https://schemas.handschuh.dev/sdlc/human-question/v1",
  "questionId": "HQ-0003",
  "state": "answered",
  "title": "WI-0051: review round 2 still requests changes. Merge it as it is?",
  "text": "Review round 2 (the configured limit) of WI-0051 ended with `changes_requested`; FIND-009 is open. ...",
  "options": [
    { "id": "A", "label": "Merge as it is and keep FIND-009 open", "action": { "kind": "merge-as-is", "openFindings": ["FIND-009"] } },
    { "id": "B", "label": "Close WI-0051 without merging", "action": { "kind": "close", "reason": "user decision" } },
    { "id": "C", "label": "Something else", "action": { "kind": "user" } }
  ],
  "allowOther": true,
  "otherAction": { "kind": "user" },
  "recommendation": { "optionId": "A", "reason": "FIND-009 is outside the work item's requirements." },
  "origin": { "agent": "sdlc-claude-entry", "stage": "needs-user", "round": 2, "workItemId": "WI-0051", "priority": "high", "askedAt": "2026-11-29T01:11:47Z" },
  "blocks": ["WI-0051"],
  "key": "needs-user:WI-0051:review-round-limit:2",
  "answer": { "optionId": "A", "text": "Merge as is, track FIND-009 separately.", "action": { "kind": "merge-as-is", "openFindings": ["FIND-009"] }, "by": "user", "via": "cli", "answeredAt": "2026-11-29T01:14:25Z" },
  "resolution": null,
  "withdrawal": null
}
```

### States

| State | Meaning | Set by | Next |
| --- | --- | --- | --- |
| `open` | Asked, not answered. | `sdlc question ask` | `answered`, `withdrawn` |
| `answered` | The user answered; the answer's action is not yet carried out. | `sdlc question answer` | `resolved`, `withdrawn` |
| `resolved` | The answer was carried out, or needed nothing more. Final. | `sdlc question resolve`, by the executor | none |
| `withdrawn` | The question no longer applies (the condition went away, or the asker or the user withdrew it). Final. | `sdlc question withdraw` | none |

A question is blocking when its `blocks` array is not empty; a non-blocking question holds nothing. A
blocking question holds the work items in `blocks`:

- while it is `open`;
- while it is `answered` and its action is carried out by the dispatcher or by the user (the hold ends when
  the question is resolved);
- not once it is `answered` with the action `continue` (the work items go on, and the answer is in the
  prompt of the next agent) or `close` (the work item goes to the integrator's `close` stage);
- not once it is `resolved` or `withdrawn`.

"Dispatching" gives the stages that follow from this.

## Commands

A new command family, `sdlc question`, with the help standard of every sdlc command (help metadata, golden
help files, characterization rows). The request asks for the first three; the other three are how agents,
the dispatcher and executors write entries.

| Command | Changes | Who runs it |
| --- | --- | --- |
| `question list` | nothing | anyone |
| `question show` | nothing | anyone |
| `question answer` | one entry, `open` to `answered` | the user; the dispatcher only to record an answer the user wrote in its session |
| `question ask` | a new entry, `open` | every sdlc agent and the dispatcher |
| `question resolve` | one entry, `answered` to `resolved` | the executor of the answer, or the user |
| `question withdraw` | one entry, `open` or `answered` to `withdrawn` | the asker, the dispatcher (rule in "Dispatching"), or the user |

### `sdlc question list`

```text
sdlc question list [--state open|answered|resolved|withdrawn|all] [--work-item <ID>] [--json]
```

- `--state`: which entries; default `open`. `all` lists every entry.
- `--work-item`: only entries whose `origin.workItemId` is that id or whose `blocks` contains it.
- Order: priority (`urgent` first), then `askedAt`, then id.

Human output, one line per question, then a count:

```text
HQ-0003  high    WI-0051  sdlc-claude-entry needs-user r2  2026-11-29T01:11:47Z  open  blocks WI-0051
         WI-0051: review round 2 still requests changes. Merge it as it is?
HQ-0004  medium  -        sdlc-steward steward             2026-11-29T02:30:00Z  open  blocks nothing
         Idea: show the age of each open question in sdlc question list?
2 open questions. Show one with: sdlc question show --question <id>
```

With no match it prints `No open questions.` (or the state asked for) and exits 0. With `--json` it prints
`cli-question-list/v1` (`https://schemas.handschuh.dev/sdlc/cli-question-list/v1`): `{ "schema", "state",
"workItemId", "questions": [ { "questionId", "state", "title", "origin", "blocks", "answeredAt" } ] }`. An
entry that does not validate is a finding naming its path, and the command exits 1; the other entries are
still listed.

### `sdlc question show`

```text
sdlc question show --question <HQ-####> [--json]
```

Prints the whole entry: id, state and title; the origin (agent, stage, round, work item, priority, asked
at); what it blocks; the text; each option as `A. <label>` with its description and `-> <action kind>`
(and who carries it out); whether free text is allowed and its action; the recommendation; and, when
present, the answer (option, text, action, by, via, answered at), the resolution, or the withdrawal. The
last line names the command to answer, for an open question. `--json` prints `cli-question-show/v1` with the
entry under `question`. An unknown or malformed id exits 1 with one line.

### `sdlc question answer`

```text
sdlc question answer --question <HQ-####> (--option <id> [--text <text>] | --text <text>)
                     [--via cli|dispatcher] [--json]
```

- `--option`: one of the entry's option ids. `--text` alone is a free-text answer and is refused unless the
  entry has `allowOther: true`.
- `--via`: default `cli`. The dispatcher passes `dispatcher` and puts the user's words in `--text`.
- Refused with exit 1, and nothing written, when the entry is not `open`, the option does not exist, or the
  answer is empty.

It records in the entry: `state: answered` and `answer` with `optionId`, `text`, the copied `action`,
`by: user`, `via` and `answeredAt`. It commits only that file to the primary branch with the subject
`HQ-####: answer: <title>`. It prints the question id, the chosen option, the action and its executor (for
example `Answered HQ-0003 with A (merge-as-is). Carried out by: the dispatcher.`), and the commit; `--json`
prints `cli-question-answer/v1` with the updated entry and the commit.

### `sdlc question ask`

```text
sdlc question ask --agent <name> --stage <stage> [--round <n>] [--work-item <ID>] [--priority <p>]
                  --title <text> --text <text | path> --option '<label>=<action json>' [--option ...]
                  [--allow-other --other-action <action json>] [--recommend <id> --because <text>]
                  [--blocks <ID> ...] [--no-blocks] [--key <key>] [--json]
```

- `--blocks` defaults to the `--work-item` when one is given; `--no-blocks` makes a non-blocking question.
- A `--key` that matches an `open` or `answered` entry is not an error: nothing is written, and the command
  prints the existing id with exit 0, so a repeated ask is harmless.
- It validates the entry before writing, allocates the id, writes `state: open`, and commits only the new
  file with the subject `HQ-####: question: <title>`. It prints the id, whether the question blocks, and
  the commit; `--json` prints `cli-question-ask/v1` with the entry and the commit.

### `sdlc question resolve` and `sdlc question withdraw`

```text
sdlc question resolve  --question <HQ-####> --by <agent|user> --outcome <text> [--json]
sdlc question withdraw --question <HQ-####> --by <agent|user> --reason <text> [--json]
```

Each sets the state and its record (`resolution` or `withdrawal`), refuses an entry in the wrong state, and
commits only that file with the subject `HQ-####: resolve: <title>` or `HQ-####: withdraw: <title>`. Each
prints the id, the new state and the commit; `--json` prints `cli-question-resolve/v1` or
`cli-question-withdraw/v1` with the entry and the commit.

## Asking without blocking, and learning of the answer

### An agent

1. When an agent needs the user, it commits what is sound on its own branch (as it does today before a flag
   or a scope request), then runs `sdlc question ask` with its agent name, the stage and round from its
   prompt, the work item, the options and their actions, and `--blocks <ID>` when its work cannot go on
   without the answer. This replaces `STATE flag`.
2. A blocking question: the agent ends its run and names the question id in its report. It does not wait.
   The question holds the work item, so no second agent is started for it.
3. A non-blocking question: the agent states in the question what it assumed (`--recommend`) and goes on with
   its work. Use it only when the work is correct under either answer, or when the answer is for later work
   (for example a reviewer asking whether a lesser finding should become a request).
4. Learning of the answer: agents are fresh instances, so the agent that asked never learns of it. When the
   question is answered, the dispatch classification starts the next agent for the work item and adds a line
   `Questions: HQ-0003` to its prompt, listing every `answered` question of the work item whose action is
   `continue`. That agent reads each with `sdlc question show`, applies the answer within what its own
   definition and guard allow, and runs `sdlc question resolve` with what it did. A non-blocking answer
   reaches the next agent started for the work item the same way.

### The dispatcher

1. The classification reports what to ask (see "Dispatching": the `ask` list). For each entry, the
   dispatcher runs `sdlc question ask` with the values given, optionally adding a recommendation after
   consulting the advisor once (as its definition allows today), and goes on with the cycle. It never calls
   `AskUserQuestion`, so it keeps recording completions and starting agents.
2. Telling the user: every cycle report lists the open questions, one line each (id, priority, work item,
   title), and the command `sdlc question answer --question <id> --option <id>`. The user answers in any
   terminal with that command. If the user instead writes the answer in the dispatcher's session, the
   dispatcher records exactly that with `sdlc question answer --via dispatcher --text "<the user's words>"`;
   it never answers on its own judgment.
3. Learning of the answer: the dispatch watcher (`sdlc-dispatch-watch.mjs` today) includes the id and state
   of every inbox entry in its signature, so the Monitor prints a line when an answer is committed, whoever
   committed it. The dispatcher then runs a cycle, and the classification lists what the answer requires
   (`start` entries and the `carryOut` list below). The 15-minute cron cycle stays as the safety net.

## Dispatching

The dispatch classification reads every entry of `.docs/human-questions/` from the primary branch with the
other committed records, and applies these rules after it has classified each work item as it does today.

1. **Open question.** A work item in the `blocks` of an `open` question is listed with stage `blocked` and the
   reason `waiting for the answer to HQ-####: <title>`. No agent is started for it, and its claim, if any,
   stays as it is. This takes precedence over `needs-user`: a flagged or round-limited work item whose
   question has been asked is `blocked` on that question, not `needs-user`. A non-blocking question changes
   no stage. A work item that no question holds (see "States") is classified exactly as without the inbox,
   including the work item a non-blocking question came from.
2. **Answered question.** What the work item gets depends on the answer's action (next section):
   - `continue`: the item is classified as without the question, and the prompt of the agent started for it
     carries the `Questions:` line.
   - an action the dispatcher carries out: the item stays `blocked` with the reason `answer to HQ-#### is
     being carried out`, and the report's `carryOut` list has an entry `{ questionId, workItemId, action,
     command }` naming the exact state-script command.
   - `close`: the item gets stage `close`, which starts the integrator (see the next section).
   - `user`: the item stays `blocked` with the reason `answered HQ-####; the step is yours: <answer>`.
3. **Resolved or withdrawn question.** It is ignored.
4. **Needs-user conditions.** Every condition that gives `needs-user` today (a flag, a review or strategy
   round past its limit, a record that is not valid JSON, a scope request without a branch, a stale claim or
   lock) is still reported, and in addition the report's `ask` list has one entry for it with a `key`, the
   origin fields, a title, a text and options with actions chosen by the condition (for a round limit:
   merge as it is, close, something else). An `ask` entry is left out while a question with its key is
   `open` or `answered`. When the classification no longer reports a condition whose question is still
   `open`, it lists that question in a `withdraw` list, and the dispatcher withdraws it.
5. **Completions and other work items.** None of these rules stops the cycle. While any number of questions
   are open, the dispatcher records every completion and starts every `start` entry; only the work items a
   question holds (see "States") are held.

When a question is answered, the held item changes on the next cycle: from `blocked` to its own stage with
the answer in the prompt (`continue`), to `close`, to `blocked` until the dispatcher's command has run, or
to `blocked` with the step named for the user. When the executor resolves the question, nothing of it is
left in the classification.

WI-0173 (planned, and depending on WI-0123) asks the classification to hold the work items of an open
blocking question, and to classify them as without the question once it is answered; it reads "open" from
`state`, "blocking" from a non-empty `blocks`, and "which work items" from `blocks`, as defined above. That
is rule 1 exactly. Rule 2, which keeps holding the work items of an answered question until the dispatcher
or the user has carried it out, is added later, by proposed item 5. WI-0161 asks, more generally, that
dispatch not be blocked by questions. Neither is changed by this document.

## Answers that require an action

### Action kinds and their executors

The action of an option is one of a closed list. Each kind names who may carry it out and how the answer
reaches it.

| Kind | Parameters | Executor | How the answer reaches it |
| --- | --- | --- | --- |
| `continue` | none | The agent the classification starts next for the work item (any stage), within its own definition and guard. | The `Questions:` line of its prompt; it resolves the question. |
| `clear-flag` | none | The dispatcher: `STATE clear --work-item <ID> --key needs-user`, then `sdlc question resolve`. | The `carryOut` list. |
| `restart-planning` | none | The dispatcher: `STATE clear --work-item <ID> --key planning`, then resolve. | The `carryOut` list. |
| `release-claim` | none | The dispatcher: `STATE release --work-item <ID>`, then resolve. | The `carryOut` list. |
| `unlock` | `lock` | The dispatcher: `STATE unlock --name <lock>`, then resolve. | The `carryOut` list. |
| `merge-as-is` | `openFindings` | The dispatcher, with the state-script command that WI-0131 adds to record the user's decision; the integrator then merges as WI-0131 plans. Until that command exists, the step is the user's, as for `user`. | The `carryOut` list, with the question id as the decision's reference. |
| `close` | `reason`, `duplicateOf` (optional) | The integrator in a new stage `close`: `sdlc work-item withdraw` (WI-0143) for a work item without a context branch, `sdlc work-item abandon` (WI-0135) for a started one, then resolve. Until the needed command exists, the step is the user's. | A `start` entry with stage `close` and the question id in the prompt. |
| `steward` | `proposal` (the request text or definition edit) | The steward at its next review: it files the request or makes the edit, then resolves. | A `Questions:` line in the steward's prompt listing the answered questions whose `origin.agent` is `sdlc-steward`. |
| `user` | none | The user, who resolves the question after doing the step. | The `blocked` reason and the dispatcher's cycle report. |

The dispatcher's executors use only state-script commands its definition already names, plus the decision
command of WI-0131. The integrator is chosen for `close` because it is the agent that already changes the
primary branch under the integrator lock.

### The three actions of the request

- **Merging a work item whose last review round requested changes.** The question the dispatcher asks for
  the round limit offers "merge as it is" with the action `merge-as-is`. On that answer the dispatcher finds
  the `carryOut` entry, runs the decision command of WI-0131 with the work item, the review record, the open
  findings from the action and the question id as the user's decision, and resolves the question. The
  classification then sends the work item to the integrator, which merges it as WI-0131 plans and names the
  decision in the merge commit. The reviewer's record is not changed. While WI-0131's command does not
  exist, the option carries the action `user`: the step stays with the user, and the `blocked` reason says
  so. The inbox does not choose between WI-0131's mechanisms; it supplies the recorded answer that WI-0131
  carries out.
- **Closing a work item as a duplicate.** The option carries `close` with `duplicateOf`. The classification
  gives the work item stage `close`, the dispatcher starts the integrator for it, and the integrator, under
  its lock, runs `sdlc work-item withdraw` or `sdlc work-item abandon` with the reason and the question id,
  then resolves the question. While neither command exists, the option carries `user` and the status change
  stays with the user, as today.
- **Committing a strategy-review record that was staged but not committed.** No agent may commit a record
  that another run wrote: the commit would claim a review that the committing agent did not make. So the
  option "commit the staged record as it is" carries `user`: it stays with the user, who commits it and
  resolves the question. The other option, "review the round again", carries `continue`: the classification
  starts a strategy reviewer for the same round with the `Questions:` line, and that reviewer replaces the
  uncommitted file with its own record and commits it in its planning worktree, which its guard already
  allows. WI-0130 plans to make the reviewer do this without a question; once it is complete, the question
  is not asked for this case.

### Any other answer

An answer whose action is `user` stays with the user. That covers every option an asker marks `user`, every
free-text answer whose `otherAction` is `user`, and every step that is not in the table above (deleting a
branch, editing a record, changing the configuration, raising a round limit). The classification keeps the
work items of such a question `blocked` with the step in the reason, the dispatcher lists it in every cycle
report, and it is held until the user carries out the step and runs `sdlc question resolve --by user`. An
asker may not invent a kind: `sdlc question ask` refuses any action outside the closed list. A `continue`
answer whose work item is complete or closed when it arrives is reported by the classification as a `user`
step. Adding an executor for a new step is a change to this list and to the executor's definition, made in
its own work item.

## Steward proposals and enhancement ideas

The steward produces two kinds of output for the user that this decision covers:

- **Proposals that need the user's approval**: a change the steward's definition reserves for the user,
  such as a change to an invariant or to the configuration. Today they are a section of the process-review
  record, carried from review to review until the user answers in a session.
- **Enhancement ideas**: features the steward thinks would help, without an observed failure behind them.
  Today the steward files only requests backed by an observed need, and records the rest as watch items.

The two routes the user named:

| | Inbox | Filing straight with `sdlc work-item new` |
| --- | --- | --- |
| What the user does | Answers yes or no per entry with `sdlc question answer`. | Nothing until the work item is planned; withdraws it later if unwanted. |
| Cost before a decision | None; nothing is dispatched. | A request is planned automatically at its priority: a planner and a strategy reviewer run for it. |
| Record of the decision | The answer, with its time, in the entry. | The request; a rejection is a withdrawal. |
| Fits | A choice only the user can make. | Work the user has already agreed to have done. |
| Configuration | None needed. | A repository-local setting, so that each repository chooses; `~/.sdlc/config.json` is per user, and a repository-local `.sdlc/config.json` does not exist yet. |

Decision:

- Proposals that need the user's approval use the inbox. They are questions by nature: only the user can
  answer, and the answer is an action. Each becomes one non-blocking question with `origin.agent:
  sdlc-steward`, `origin.stage: steward`, `origin.workItemId: null` and the action `steward` for "yes". The
  process-review record names the question id instead of carrying the text from review to review.
- Enhancement ideas use the inbox by default, and a repository may send them straight to `sdlc work-item new`
  with a repository-local setting: `.sdlc/config.json` in the repository, key `steward.enhancementIdeas`,
  value `inbox` (default) or `work-item-new`. On the inbox route an idea is a non-blocking question whose
  "yes" option carries the action `steward` with the request text; the steward files it at its next review.
- Requests backed by an observed need are unchanged: the steward files them with `sdlc work-item new`, as its
  definition says today.

Reason: an idea filed as a request is planned automatically, which costs a planner run and a strategy review
before the user has said that the idea is wanted, and planning cost is the largest part of a planned work
item (process review of 2026-11-29, second review, "What the numbers show"). The inbox costs nothing until
the user answers, and one place for everything the user decides is easier to keep up with than two. A
repository that wants ideas in the queue at once can still choose that, in the repository-local file the
user preferred.

This decision is only about where the steward's output for the user goes, which WI-0123_REQ_002_AC_004 asks
for. It does not decide the text of the steward's definition that the process reviews propose, whether a
roadmap section exists, which agents may run `sdlc work-item new`, or how often the steward runs.

## Relation to the process-review proposals

The process reviews under `.docs/process-reviews/` carry proposals P1 to P18. WI-0123 is the user's decision
on P1. This document adopts, rejects and schedules none of P2 to P11, and none of the proposed work items
below carries one of them out. Where the design touches a neighboring subject it leaves the existing rule as
it is: stale claims and locks become questions while the classification reports them, and whether a stale
claim is released without asking is left to its own work item; the proposed items are ordered only by what
each needs from another, which says nothing about when they are planned relative to other work items.

## Proposed implementation work items

In dependency order. Each needs only earlier items, and each is small enough to plan on its own. Filed work
items that one of them needs are named under "Also needs"; they are not part of this list and are not
changed by it.

1. **Human-question schema and read commands.**
   Changes: the schema `human-question/v1`; a reader that loads every `.docs/human-questions/HQ-*.json` from
   the primary branch's committed tree and validates it; `sdlc question list` and `sdlc question show` with
   their response schemas `cli-question-list/v1` and `cli-question-show/v1`, help metadata, golden help
   files and characterization rows; SKILL.md documents the inbox and the two commands.
   Needs first: none.
2. **Inbox write commands.**
   Changes: `sdlc question ask`, `answer`, `resolve` and `withdraw`, with the id allocation, the state
   transitions, the key rule, the closed list of action kinds, and the `work-item new` commit path
   (isolated index, compare-and-swap, retry, rollback) run in the main checkout whatever the starting
   directory, under the `main-checkout` lock with exit 2 when it is held; their response schemas, help and
   SKILL.md.
   Needs first: 1.
3. **Agent guard rules for the inbox commands.**
   Changes: the agent guard treats `sdlc question ask|answer|resolve|withdraw` as commands that change
   repository state; it allows `ask` to every agent and the dispatcher, `answer` only to the dispatcher,
   `resolve` and `withdraw` to every agent and the dispatcher, and keeps every other rule.
   Needs first: 2.
4. **Hold the work items of an open blocking question.**
   Changes: the dispatch classification lists the items in an open question's `blocks` as `blocked` with
   the question in the reason, ahead of `needs-user`, and starts nothing for them; once the question is
   answered they are classified as without it; nothing else changes. WI-0173, planned and depending on
   WI-0123, asks for exactly this and would be this item.
   Needs first: 1.
5. **Route answers and turn needs-user conditions into questions in the classification.**
   Changes: the classification applies the rules of "Dispatching" for answered questions (the `Questions:`
   prompt line, the hold of an answered question until the dispatcher or the user has carried it out, the
   `carryOut` list, the `user` reason), adds the `ask` and `withdraw` lists for
   needs-user conditions, and the dispatch watcher's signature includes the inbox entries.
   Needs first: 1, 4.
6. **The dispatcher asks through the inbox.**
   Changes: `sdlc-claude-entry.md` loses `AskUserQuestion` from its tools and its "Ask the user" section:
   it runs `sdlc question ask` for the `ask` list, carries out the `carryOut` list with the state-script
   commands named there and resolves each question, withdraws the `withdraw` list, lists the open questions
   in its cycle report, and records an answer the user writes in its session with `--via dispatcher`.
   Needs first: 2, 3, 5.
7. **Agents ask through the inbox and read their answers.**
   Changes: the planner, strategy reviewer, implementer, reviewer, scope-request reviewer and integrator
   definitions replace `STATE flag` with `sdlc question ask` (blocking, or non-blocking under the rule
   above), read the `Questions:` line of their prompt, apply each answer within their own rules, and
   resolve it; the strategy reviewer may replace an uncommitted record of its round when an answer tells
   it to review the round again.
   Needs first: 2, 3, 5.
8. **Close a work item on the user's answer.**
   Changes: the classification gives a work item with an answered `close` question the stage `close`; the
   integrator definition gains that stage (lock, `sdlc work-item withdraw` or `abandon`, resolve); the
   guard lets the integrator run those two commands.
   Needs first: 5, 7. Also needs: WI-0143 and WI-0135 complete.
9. **Carry out "merge as is" from the inbox.**
   Changes: the classification's `carryOut` entry for a `merge-as-is` answer names WI-0131's decision
   command with the question id; the dispatcher definition runs it and resolves the question.
   Needs first: 6. Also needs: WI-0131 complete.
10. **Steward proposals and enhancement ideas through the inbox.**
    Changes: `sdlc-steward.md` asks a non-blocking question for each proposal that needs the user's approval
    and, on the inbox route, for each enhancement idea; it carries out the answered questions in its prompt
    first and resolves them; the classification adds those questions to the steward's prompt; a
    repository-local `.sdlc/config.json` with the key `steward.enhancementIdeas` is read (absent file or key:
    `inbox`).
    Needs first: 2, 3, 5.

### Coverage of the design

| Part of the design | Item |
| --- | --- |
| Layout of `.docs/human-questions/`, the entry and its schema, the states | 1 |
| `sdlc question list` and `sdlc question show` | 1 |
| `sdlc question answer` and what it records | 2 |
| `sdlc question ask`, `resolve`, `withdraw`, the key rule, the closed list of actions | 2 |
| Who may run each command | 3 |
| An agent asks without waiting and learns of the answer through its prompt | 5, 7 |
| The dispatcher asks without waiting, tells the user, and learns of answers through the watcher | 5, 6 |
| An open blocking question holds only its work items | 4 |
| An answered question holds its work items until the dispatcher or the user has carried it out | 5 |
| Where the write commands run, and the `main-checkout` lock | 2 |
| What changes when a question is answered; completions and other items keep moving | 5, 6 |
| `continue`, `user` and the dispatcher's actions (`clear-flag`, `restart-planning`, `release-claim`, `unlock`) | 5, 6, 7 |
| Merging past the last review round | 9 |
| Closing a work item as a duplicate | 8 |
| The staged strategy-review record | 7 (review again); the user (commit as it is) |
| Any other answer stays with the user | 2, 5, 6 |
| Steward proposals and enhancement ideas, and the repository-local setting | 10 |

## Limitations

- Every inbox write is a commit on the primary branch. Today a request commit landing during an integration
  makes the integrator run its gates again (third review, issue 6, filed as WI-0128); an inbox commit has
  the same effect until a rule like WI-0128's covers `.docs/human-questions/` as well.
- The integrator does not hold the `main-checkout` lock while it merges. An inbox commit at that moment
  meets the same race as a request filed with `work-item new` today: the compare-and-swap keeps the inbox
  side safe, and the design does not change the integrator.
- The dispatcher can record an answer it was told in its session; nothing proves that the user wrote it,
  as for WI-0131's decision command. The `via` field makes such answers visible.
- The design is checked by inspection only; nothing here is implemented or tested.
