# doc: show positive and negative polarity in the remaining test-strategy v1 examples

## Observed need

WI-0046 (review task WI-0046-30000000, finding WI-0046-30000000_FIND-003) added guidance to
schemas/sdlc-task-test-strategy/v1/sdlc-task-test-strategy.schema.json that asks authors to state the
polarity at the start of each test case `purpose` ("Positive case: ..." or "Negative case: ...") and says
the minimum required set includes a negative case for every behavior that can fail, alongside the
positive cases. WI-0046 scoped the example changes to five test-case example sites, which now show a
labeled negative TC-001 and positive TC-002.

Examples outside those sites still show the old single-case form, so they contradict the new text that
sits next to them:

- `/properties/result/oneOf/1/properties/testCases/items/properties/purpose/examples` and
  `/$defs/TestCase/properties/purpose/examples` are `["Prove the validation boundary for malformed input."]`,
  with no polarity word.
- `/properties/result/oneOf/1/properties/minimumRequiredTestCaseRefs/examples` is `[["TC-001"]]`.
- The coverage examples at `/properties/result/oneOf/1/properties/coverage/examples`,
  `/properties/result/oneOf/1/properties/coverage/items/examples`, and `/$defs/Coverage/examples` list
  `testCaseRefs: ["TC-001"]` alone.

Evidence: the WI-0046 implementation result lists this as a scope finding in its limitations, and the
WI-0046 reviewer confirmed the values above on commit 4cfcb0e.

## Request

Update only those `examples` annotations so each `purpose` example carries a polarity label and the
minimumRequiredTestCaseRefs and coverage examples list both a negative and a positive case, consistent
with the WI-0046 examples. Change no validation keyword, keep every example valid against its
subschema, and extend tests/test-strategy-schema-guidance.test.ts if its polarity check should cover the
new sites.
