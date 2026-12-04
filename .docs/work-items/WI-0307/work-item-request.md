---
title: work-item summary must report the status of a withdrawn request as withdrawn, as work-item list does
priority: low
authoredBy: sdlc-reviewer WI-0143
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Work item: WI-0143 (`work-item withdraw` and the `withdrawn` status), re-review of tip
c34cff6e after its rebase onto master 1c4cf3bf.

Two accepted work items give criteria that the merged code satisfies literally and that together mislead:
WI-0101_REQ_001_AC_002 requires the plain summary of a request-only work item to say `Status: written`, and
WI-0143_REQ_008_AC_002 requires the `--json` summary of a withdrawn request to equal the one of the same request
without `status`. WI-0143 wrote its criterion before WI-0101 gave the summary a status. The result:
`sdlc work-item summary --work-item WI-0004` of a request that `work-item withdraw` withdrew prints
`Status: written` (and `"status": "written"` with `--json`), while `sdlc work-item list` shows `withdrawn` for the
same item (reproduced in the reviewer scratch `.claude/.scratch/WI-0143/reviewer-rr-smoke-output.txt`).
`schemas/sdlc-cli-work-item-summary/v2/sdlc-cli-work-item-summary.schema.json` describes `status` as "or written
for a request-only work item, as work-item list reports it", and WI-0101_REQ_001 says the summary "must show the
work item's status". The test WI-0143-10000000_TC-REQUEST-STATUS-READERS in tests/work-item-summary.test.ts pins
the `written` output. Nothing in `.claude/agents` or `.claude/scripts` reads the summary's status, so the effect is
what a user or agent reads.

## Required behavior

`work-item summary` of a request whose front matter has `status: withdrawn` reports the status `withdrawn`, in the
plain `Status:` line and in the `status` of the `--json` response, so it agrees with `work-item list`. The request
body and title are read as before. Update the TC-REQUEST-STATUS-READERS expectation, the description in the
summary response schema and the `work-item summary` row of SKILL.md section 2.

## Scope limits

Only `work-item summary`, its response schema description, its tests and the SKILL.md row. The status values, the
request document rule, `work-item list` and the withdraw command do not change.
