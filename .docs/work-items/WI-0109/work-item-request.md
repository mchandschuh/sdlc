# Stop recording review reproducibility digests that nothing computes

## Observed need

`schemas/sdlc-task-review/v1/sdlc-task-review.schema.json` requires four digests in every review result, under
`result.reproducibility`: `policyDigest`, `renderedPromptDigest`, `agentConfigurationDigest` and
`executionReceiptDigest`. The schema describes them as "Content digests that allow the host to reproduce which
policy, rendered prompt, agent configuration, and execution receipt governed the result."

Nothing computes them. `grep -rn policyDigest src scripts .claude` finds no match, and no agent definition
mentions them. A reviewer who has to record a valid result therefore writes `sha256:` followed by 64 zeros.

Found by the process reviews of 2026-11-28 and 2026-11-29 in the sdlc repository:

- On master at 93cacd8, 42 review task records under `.docs/work-items/*/steps/` have the field, and 41 of them
  hold all-zero digests.
- That includes the reviews of WI-0044, WI-0061, WI-0062 and WI-0063, which were merged on 2026-11-29.
- The reviewers of WI-0051 and WI-0067 each reported on 2026-11-29 that the reproducibility digests in their
  record are placeholders, under what they could not verify: a review spends a statement on a required field
  that carries no information.

A review record that validates while its digests are placeholders reads as reproducible when it is not.

## Required behavior

- A reviewer can record a valid review result without inventing a digest value.
- Each of the four fields is either computed by an sdlc command from the content it names, with the reviewer
  definition naming that command, or is no longer required by the schema and no longer written. Planning
  decides this for each field and records the reason.
- A review result written after this change holds no all-zero digest.
- Existing review records stay valid and are not rewritten.

## Scope limits

The review task schema (a new version if the change requires one), the code or reviewer-definition text needed
for the choice made for each field, and tests. No change to any other field of the review result, to the review
decision or the findings, or to what a review checks. No change to other task schemas. Existing records under
`.docs/work-items/` are not edited.
