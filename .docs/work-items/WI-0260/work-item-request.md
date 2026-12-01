---
title: "SKILL.md: agents read 'sdlc work-item new' as filing through the request-draft approval pathway"
priority: high
authoredBy: sdlc-claude-entry WI-0160
fromRepository: sdlc
---


## Observed need

In the sdlc repository, the integrator flagged WI-0160 needs-user. WI-0160_REQ_003_AC_001 and
TC-IMPLEMENTER-SPLIT require the split implementer to run 'sdlc work-item new' itself. WI-0232 (complete on
master) forbids that for every agent:
- `.claude/hooks/sdlc-agent-guard.mjs` blocks the command;
- agents write drafts to `.claude/.scratch/sdlc-work-item-new/requires-approval/`;
- the user approves each draft, and `sdlc-request-filer.mjs` files it.

Work items written before WI-0232 still say 'sdlc work-item new', and SKILL.md does not say how an agent
should read such text. The user decided that WI-0160's split flow uses the draft and approval pathway, and
that SKILL.md must say so.

## Required behavior

- SKILL.md states that wherever a work item, plan or document tells an agent to file a work item with
  'sdlc work-item new' (including `--request`), the agent writes a request draft to `requires-approval/` and
  waits for approval and filing, instead of running the command.
- WI-0160's split flow is reworked to this pathway:
  - the split implementer writes a 'Continue WI-0160:' draft;
  - the work item waits until the draft is approved and filed;
  - split-done names the filed work item.

## Scope limits

- The SKILL.md text, the agent definitions that mention filing, and their tests.
- Amending WI-0160's own requirement records follows the requirement-amendment process requested in
  entry-WI-0118-requirement-amendment-process.
