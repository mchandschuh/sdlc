---
title: Queue new work-item requests as files, approve them, and file them through a lock-holding filer
priority: high
---

Requested by: sdlc-claude-entry (dispatcher session, 2026-11-30)

## Observed need

In repository /home/michael/src/github/sdlc, agents cannot file work-item requests, and every request found during dispatch has to be filed by hand. The evidence:

- **WI-0161:** its planner was denied filing two prerequisite requests. The drafts sit in `../sdlc-WI-0161-planning/.claude/.scratch/WI-0161/` (`planner-request-item-3-guard.md` and `planner-request-item-5-routing.md`), and WI-0161 has been flagged for the user since.
- **The dispatcher:** it may not file requests at all. Its integrator commit-trailer defect request (11 planning merge commits with wrong trailers) could only be handed to the user as text.
- **The cost:** request texts given in reports are lost on compaction or restart unless someone copies them out by hand.

## Required behavior

1. **Draft directories.**
   - Drafts live in the main checkout under `.claude/.scratch/sdlc-work-item-new/`, with subdirectories `requires-approval/`, `accepted/`, `rejected/` and `failed/`. `.claude/.scratch/` stays gitignored.
   - Each draft is a `.md` file with a header block: title, priority, `requestedBy` (agent and work item), and a key equal to the filename. The body has "Observed need", "Required behavior" and "Scope limits" sections.
2. **Writing drafts.**
   - The dispatcher (`sdlc-claude-entry`) and every sdlc agent may write new drafts only to `<main checkout>/.claude/.scratch/sdlc-work-item-new/requires-approval/*.md`. Their guards allow nothing else new.
   - Until a request-acceptor agent exists, all drafts start in `requires-approval/`, and nothing writes to `accepted/` directly.
3. **Approving and rejecting.**
   - New state-script commands: `request approve <key>` moves a draft to `accepted/`; `request reject <key> --reason <text>` moves it to `rejected/` and records the reason.
   - Both log events. The dispatcher's guard allows them, and the dispatcher runs them only on the user's answer.
4. **Classification and watcher.**
   - `sdlc-dispatch-preview.mjs` reports `counts.requires-approval` and a `requests` list (key, title, priority, requestedBy, path).
   - `sdlc-dispatch-watch.mjs` includes that list in its change signature.
   - The dispatcher definition shows the count in every report, shows a draft's full text on request, and asks the user to approve or reject each draft.
5. **The filer.**
   - A filer script, started by the dispatcher as a Monitor, watches only `accepted/`.
   - **When it files:** only when both the integrator lock and the main-checkout lock are free. It then takes the main-checkout lock and checks that the main checkout is on the primary branch with no tracked changes.
   - **How it files each accepted draft:** run `sdlc work-item new --request <file> --priority <p>`, then commit with the configured `commitTrailer` and a `Request-Draft: <key>` line in the message. Delete the draft only after confirming the commit is on the primary branch.
   - **Afterwards:** release the lock and print one line per outcome: `filed <key> as WI-NNNN at <sha>`, `failed <key>: <reason>`, or `waiting for lock`.
6. **Idempotency.**
   - On start-up and before each filing, the filer searches primary-branch history for `Request-Draft: <key>`. If found, it deletes the draft without filing it again.
   - A draft whose header does not parse after a settle period goes to `failed/` with the reason.
   - On any failure, the filer undoes its own uncommitted changes before releasing the lock.
7. **Interaction with merges.**
   - The classification does not offer integrate or plan-integrate while the filer holds the main-checkout lock.
   - An integrator that finds the main-checkout lock held reports that as waiting, not as a failed precondition, so filing never causes a work item to be flagged for the user.
8. **Tests:**
   - guard rules for each agent: draft writes allowed only in `requires-approval/`;
   - moving drafts with approve and reject;
   - the classification's count and list;
   - the filer waiting for both locks;
   - idempotency after a crash between commit and delete;
   - parse failures going to `failed/`;
   - the configured trailer and the `Request-Draft` line on every filing commit.

## Scope limits

- Do not build the request-acceptor agent here. File it as a separate work item later; it would decide which drafts move to `accepted/` without the user.
- Do not let any agent run `sdlc work-item new`, `git commit` or file writes outside `requires-approval/`. Only the filer commits requests.
- Do not change the integrator's merge procedure except for the lock-wait behaviour in item 7.
