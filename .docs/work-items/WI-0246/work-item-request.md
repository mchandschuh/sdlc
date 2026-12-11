---
title: "test: pin that work-item list --search skips YAML keys inside sequence items"
priority: low
---


## Observed need

Observed in the sdlc repository, work item WI-0167 (`work-item list --search needs improvement`), review round 2
of branch WI-0167-search-field-names at 25f52c85.

WI-0167 makes `sdlc work-item list --search <text>` skip field names: request front-matter keys, JSON property
names, and YAML mapping keys. In src/core/work-item-list-filter.ts, `yamlKeyRanges` cuts the keys of every map,
including maps that are items of a sequence (`- id: a` / `  priority: low`). That is where most keys of a real
task record live (`testCases`, `inputs`, `requirements`, `coverage` are sequences of mappings).

The code handles it: a reviewer probe in which `priority` occurs only as a key inside sequence items (block and
flow) lists nothing for `--search priority` (WI-0167 worktree, `.claude/.scratch/WI-0167/reviewer-r2-seqprobe.txt`).
But no test pins it. The WI-0167 fixture puts its YAML-only `priority` keys at the top level and in a nested map,
never inside a sequence. Mutant M12 of the review, which stops recursing into sequence items so that their keys
are searched again, passes all five WI-0167 tests (`.claude/.scratch/WI-0167/reviewer-r2-mutations.txt`). A later
change to the filter could bring back the over-matching the request complained about, on exactly the records
users search, without a failing test.

## Required behavior

- Add a fixture item to the WI-0167 FIX-SEARCH-REPO of tests/work-item-list-filter.test.ts whose only occurrence
  of `priority` is a mapping key inside a sequence item of a YAML task record, and extend
  WI-0167-10000000_TC-SEARCH-SKIPS-FIELD-NAMES (or add a marked test case) so that the item is not listed.
- The test must fail when `yamlKeyRanges` does not recurse into sequence items.

## Scope limits

- Test-only: no change to src/core/work-item-list-filter.ts or to the matching rule.
- Do not change the other WI-0167 fixture items or the expected ID lists of the existing tests other than the one
  extended.
- WI-0166 (active) also owns tests/work-item-list-filter.test.ts; order after it lands.
