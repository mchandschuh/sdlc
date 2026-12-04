---
title: "Dispatcher: request drafts awaiting approval must not stop dispatching"
priority: high
authoredBy: sdlc-steward WI-0149
fromRepository: sdlc
---


## Observed need

Observed in the sdlc repository (/home/michael/src/github/sdlc) by the process review of 2026-11-30, second
review (`.docs/process-reviews/2026-11-30.md`, issue 1), in the dispatcher session started at
2026-11-30T18:42:34Z. All times are UTC.

`.claude/agents/sdlc-claude-entry.md`, "Ask the user (AskUserQuestion), never decide", tells the dispatcher to
ask about "every draft in `requests`" with AskUserQuestion (added by WI-0232), and ends with "While a question
is open, keep dispatching other items." The dispatcher cannot do both: AskUserQuestion is a tool call that
returns only when the user answers, so until then the session records no agent completion and starts no agent.

From 18:43:15 to 20:36:46 (113 minutes) the dispatcher asked 18 questions. 15 of them asked whether to approve
a request draft; 11 of those drafts had priority `low`. A question was open for 3,934 seconds, 58 % of the
window. The two longest:

- 19:51:06 to 20:24:41 (33.6 minutes), about the `low` draft `WI-0178-sdlc-reviewer-entry-hold-command`.
  The integrator of WI-0149 (`urgent`) recorded its re-review at 19:51:18 and released the integrator lock;
  nothing held that lock again until 20:25:10, while the classification of 19:50:00 counted 17 work items in
  `integrate` and 13 in `plan-integrate`. Seven finished agents were recorded only at 20:24:51: the integrator
  of WI-0149, the planners of WI-0251 (`urgent`) and WI-0217, the implementers of WI-0174 and WI-0242, and the
  reviewers of WI-0106 and WI-0178. The event log has no event between 19:51:18 and 20:24:45.
- 19:25:56 to 19:36:16 (10.3 minutes), about the draft the dispatcher wrote for WI-0251. Four finished agents
  (review of WI-0149, implementers of WI-0133 and WI-0173, planner of WI-0250) were recorded at 19:36:38.

The user then wrote, at 20:25:25: "for the next 4 hours, do not question regarding new work item request
approvals, let them pile up", and at 20:26:18: "for the next 4 hours, do not ask questions, continue to run
dispatch operations w/out human interaction -- don't block dispatch operations for any reason unless human
operator directs otherwise". Both instructions end with the session.

WI-0161 ("Prevent needs-user items from blocking dispatch") asks for the general fix through the
human-questions inbox of WI-0123. It is flagged `needs-user` and needs four work items first, two of which are
not filed. The design of WI-0123 (`.docs/human-questions-design.md`) was written before WI-0232 and does not
mention request drafts. No request or work-item.json asks for drafts to be handled without a blocking
question (searched: `sdlc work-item list --json`, every request and work-item.json for `AskUserQuestion` and
`requires-approval`, and the draft directories).

## Required behavior

- The dispatcher never opens a blocking question (AskUserQuestion) for a request draft.
- It tells the user about each draft once, in its cycle report, when the draft first appears in `requests`:
  `key`, `title`, `priority`, `requestedBy` and `path`. Later reports give the number of drafts awaiting
  approval, which the classification already counts as `requires-approval`.
- It runs `request approve <key>` or `request reject <key> --reason <text>` only when the user says so for
  that draft in a message, as today. It shows a draft's full text when the user asks for it.
- Agent completions are recorded and start entries are started whether or not drafts await approval.
- `tests/agent-definitions.test.ts` pins the rule.

## Scope limits

- Only how the dispatcher handles the drafts in `requests`. Questions about `needs-user` items, stale claims
  and locks, and `config-invalid` stay as they are; WI-0161 and the human-questions inbox replace those.
- Who approves does not change: only the user approves or rejects a draft, and the dispatcher never does so
  on its own judgement or on an agent's report.
- No change to the request filer, the draft format, the state script's `request` commands or the guard.
