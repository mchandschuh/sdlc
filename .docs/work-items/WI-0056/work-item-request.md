# Remove unit-test dependencies on live .docs/work-items data

## Details

Unit tests must not read or depend on the repository's own `.docs/work-items/*` data. That data is mutable:
qualifying, completing, or editing a work item changes it, which breaks tests that use it as a fixture
(07e9989 qualified WI-0042 and broke "lists request-only work items from their Markdown heading"; fd38596
fixed that one test).

Replace every remaining test dependency on live `.docs/work-items/*` content in tests/ with temporary
fixture repositories or fakes that simulate work-item directories. Tests may still validate repository-owned
schemas under schemas/, which are versioned contracts rather than mutable work-item data. Add a guard that
fails the suite when a test reads `.docs/work-items` from the repository root.
