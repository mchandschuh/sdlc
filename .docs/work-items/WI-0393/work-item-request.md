---
title: "Recovery session 2/3: let the dispatcher recommend and start a recovery session once the owner approves"
priority: high
authoredBy: Claude Code session (owner request)
fromRepository: sdlc
dependsOn:
  - WI-0392
  - WI-0161
---

Part 2 of 3: the dispatcher recommends a recovery session and starts it once the owner approves.

## Observed need

On 2026-12-23, within 18 minutes (16:06Z to 16:24Z), five work items were flagged `needs-user` for one shared cause: WI-0322, WI-0331, WI-0345, WI-0323 and WI-0271, whose flag also asks a second question about its plan. The records held `~/src/github/sdlc` as `repository.root`, which the work-item schemas refused. WI-0331's flag says the pre-commit hook "refuses every commit that stages a path of this work item". The cause lay outside every one of these work items. Commit 0320dcdfe (17:08Z), which names no work item, corrected the schemas, and four of the flags were cleared at 17:31Z, 85 minutes after the first.

The dispatcher has no answer for such a case: its definition says anything beyond its listed commands "is the user's to do". The owner asked on 2026-12-28 for an escape hatch, and for every use of it to be reviewed so that few cases need it. The evidence above is one incident. The sdlc repository has no guidelines file, so no scope clause can be named.

The owner, on 2026-12-28: "we want the dispatcher to have permissions to execute this command, so a user can delegate from the dispatcher session to this escape hatch feature easily. the dispatcher should be aware of it, but should not invoke it without explicit human operator approval (no commit required, simply a message in the chat or an answer to the question, dispatcher can recommend it as a fix as well)".

## Required behavior

1. The dispatcher runs the recovery command of part 1 itself, without a permission prompt: the launch allows that one command, and the agent guard allows it for the dispatcher role only.
2. The dispatcher's definition describes the command, when it helps and how to start it. It stays responsive while a session runs and reports the outcome.
3. It starts a session only after the owner approves it for that work item, by a chat message or by the answer to a question. No commit or inbox entry is needed. It never starts one on its own judgment or on an agent's report.
4. The command requires the owner's words as an option and puts them in the record.
5. The dispatcher may recommend a session with its reason, and offers it as an answer for a `needs-user` item. The owner can also ask for one for any work item.
6. It does not recommend one for an open or rejected escalation, an owner hold, a draft approval or a review-round limit: those are decisions, not obstructions. The classifier does not separate obstructions from questions, so the dispatcher judges from the flag's text.
7. When Claude Code refuses the dispatcher's call, the dispatcher prints the exact command for the owner to run.

## Scope limits

- No start without the owner's approval. The guard can check who runs the command and that the owner's words are given, not that the owner wrote them; part 3 has the steward compare them with the transcript.
- No other new permission for the dispatcher.

## Order

WI-0161 rewrites the section of the dispatcher's definition that asks the user, so this lands after it.
