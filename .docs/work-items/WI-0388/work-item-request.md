---
title: "work-item trace: recognize tests in C# test files"
priority: urgent
authoredBy: personalcb session
fromRepository: personalcb
---

## Observed need

A consumer repository with a C# (NUnit) test suite cannot merge a work item on the user's `merge-as-is` decision,
because `sdlc work-item trace` cannot read C# test files. Observed with sdlc 0.20.0; the finder on `master`
(`src/core/test-declarations.ts`) still reads JavaScript and TypeScript only: `it(...)` and `test(...)` calls.

A work item whose executable tests were all in `*.cs` files had 43 gaps, every one `TEST_SELECTOR_UNMATCHED`, so
`work-item trace` exited 1. The tests existed, carried their markers and passed. No selector value can close these
gaps. `sdlc-integrator.md`, "A user decision", requires `sdlc work-item trace` to exit 0 before the merge, so the
work item cannot be merged that way. The same gaps also make `work-item evidence-check` report `trace-gap`.

The shape of one affected test (names replaced):

```csharp
[TestFixture]
public sealed class ExampleTests
{
    // SDLC-TEST-CASE: WI-0001-10000000_TC-EXAMPLE
    [TestCase(TestName = "WI-0001-10000000_TC-EXAMPLE: the example holds")]
    public void test_example()
    {
    }
}
```

Its `testImplementations` entry has the path of the `.cs` file and the selector `test_example`, the method name. The
marker is directly above the attribute line. The test-case id is in the `TestName` string, since a C# identifier
cannot hold it.

## Required behavior

- `work-item trace` finds test declarations in `.cs` files: a method with an NUnit `[Test]`, `[TestCase(...)]` or
  `[TestCaseSource(...)]`, an xUnit `[Fact]` or `[Theory]`, or an MSTest `[TestMethod]` attribute.
- A selector that is the method name selects that method. A `TestName` string of the method selects it too.
- `TEST_TITLE_ID_MISSING` is not reported when the test-case id is in a `TestName` (or `DisplayName`) string of the
  selected method. Where a framework gives the method no such string, the marker directly above the method is enough.
- `MARKER_NOT_ABOVE_TEST` accepts a marker directly above the first attribute line of the method.
- Comments and string literals that only look like a test are not read as one.
- JavaScript and TypeScript files are handled as today.
- A released version contains this, so that rebinding a repository to it is enough.

## Acceptance check

With the example above committed and its records in place, `sdlc work-item trace` reports no gap for the case and
exits 0. Removing the method, or moving the marker away from it, still reports a gap.

## Scope limits

- Only the test-declaration finder of `work-item trace` and the gaps that depend on it. The marker scanner and the
  pre-commit `testCase` check are unchanged.
- No C# compilation or execution: the finder reads file text.
- Other languages are out of scope.
- The sdlc repository has no guidelines file (`.docs/repository-guidelines.md`), so no scope clause can be named. The
  request should be accepted because test-case traceability is meant to work in consumer repositories.
