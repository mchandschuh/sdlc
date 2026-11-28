# Stored work-item fixtures

Test-owned snapshots of work-item records. Tests copy them into a temporary repository's
`.docs/work-items/<id>/` with `copyStoredWorkItemFixture` (tests/support/work-item-fixture-repository.ts).

They are fixtures, not live records: tests must never read the repository's own `.docs/work-items`
(enforced by tests/support/live-work-items-guard.ts). Edit a fixture only together with the tests that
assert against it. No path below this directory may contain a `.docs/work-items` segment.
