---
title: Steward proposals and enhancement ideas as non-blocking questions in the inbox
priority: low
authoredBy: sdlc-implementer WI-0182
fromRepository: sdlc
---

## Observed need

The steward's proposals that need the user's approval are carried from review to review in the process-review
records: `.docs/process-reviews/2026-11-30.md` still lists P1, P8 to P12, P14 to P18 and P24 to P29 as open
proposals. `.docs/human-questions-design.md` (WI-0123), "Steward proposals and enhancement ideas", decides that such
proposals become non-blocking questions in the inbox, and that enhancement ideas go to the inbox by default, or
straight to `sdlc work-item new` when a repository chooses so in a repository-local setting. Its proposed work item
10 builds that.

## Required behavior

As item 10 of `.docs/human-questions-design.md` describes:

- `sdlc-steward.md` asks one non-blocking question for each proposal that needs the user's approval
  (`origin.agent: sdlc-steward`, `origin.stage: steward`, no work item, action `steward` for "yes"), and the
  process-review record names the question id instead of carrying the text.
- On the inbox route, each enhancement idea is a non-blocking question whose "yes" option carries the action
  `steward` with the request text.
- At its next review the steward first carries out the answered questions listed in its prompt (filing the request
  or making the edit) and resolves them; the classification adds those questions to the steward's prompt.
- A repository-local `.sdlc/config.json` with the key `steward.enhancementIdeas`, `inbox` (the default, also when the
  file or key is absent) or `work-item-new`, is read.

## Scope limits

- Requests backed by an observed need keep their current route.
- Do not decide the steward's frequency or which agents may file requests.

## Depends on

WI-0206 (design item 2), and design items 3 and 5 (request drafts `WI-0161-steward-question-guard-rules.md` and
`WI-0161-steward-question-answer-routing.md`, waiting for approval on 2026-12-01), or the work items filed from them.
Check WI-0207 (planned), "Review steward suggestions and create work items", for overlap before filing.

## Source

Roadmap 2026-12-01 (`.docs/roadmaps/2026-12-01/`), request 0205, phase 02 "questions that never stop dispatching".
Reviewed documents: `.docs/human-questions-design.md` ("Steward proposals and enhancement ideas", proposed item 10);
`.docs/process-reviews/2026-11-30.md` ("Proposals that need the user's approval").
