---
title: Match glob entries of forbiddenFileWrites and forbiddenFileReads in scope-request checks
priority: low
authoredBy: sdlc-reviewer WI-0212
fromRepository: sdlc
---


# Observed need

Observed in the sdlc repository while reviewing WI-0212 (branch WI-0212-forbidden-scope-requests, tip
b321f422). WI-0212 makes `STATE scope-request` refuse a requested path that overlaps a non-goal's
`forbiddenFileReads` entry, and record a path under a `forbiddenFileWrites` entry in a `forbidden` list
for the scope-request reviewer. Its requirement WI-0212_REQ_001 gives `.env` as the example of a file a
scope request can never justify.

`scopeRequestCheck` in `.claude/scripts/sdlc-dispatch-preview.mjs` compares each requested path with each
entry through `pathsOverlap` (line 846), which is a literal comparison: equal, or one is a directory prefix
of the other. Almost every work item of this repository, WI-0212 included, has a test-isolation non-goal
whose `forbiddenFileWrites` and `forbiddenFileReads` are `[".env", ".env.*"]`. `.env.*` is a glob, so a
request for `.env.local` or `.env.production` overlaps no entry: it is neither refused as a forbiddenFileReads
path nor listed in `forbidden`, and the scope-request reviewer is not told that a non-goal covers it. Only
the reviewer's general "In scope" judgement stands between such a request and a grant. The literal
comparison predates WI-0212 (the old forbiddenFileWrites refusal missed the same paths), so it was not a
finding against WI-0212; WI-0212 made the read refusal new, which makes the gap matter.

# Required behavior

- A requested path matches a `forbiddenFileWrites` or `forbiddenFileReads` entry that contains glob
  characters (`*`, `?`, `[...]`) when the glob matches the path, or matches a directory prefix of it; an
  entry without glob characters keeps today's literal overlap rule.
- A path matching a forbiddenFileReads glob is refused with the same problem text as a literal entry; a
  path matching a forbiddenFileWrites glob is recorded in `forbidden` with the entry as written.
- A test in tests/claude-entry-dispatch.test.ts proves both, with a fixture whose non-goal lists `.env.*`,
  and a negative case that `.envrc` or `src/env.ts` does not match.

# Scope limits

- Only the scope-request checks of the orchestrator scripts. The agent guard, the hooks, the CLI and the
  schemas are unchanged, and the schema meaning of the entries is not redefined.
- Requested paths keep rejecting wildcards.
