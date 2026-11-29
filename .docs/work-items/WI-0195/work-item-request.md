---
title: Trim the front-matter title in the work-item new --file commit subject
priority: low
---

## Observed need

Found in the WI-0183 review (round 1, finding WI-0183-30000000_FIND-002). `sdlc work-item new --file <path>`
takes the commit subject title from the file's front-matter `title` unchanged, while the `--title` path trims
the title first (`titleValue` in src/core/work-item-new.ts). The request document rule accepts a title with
leading or trailing spaces (`title: "  spaced: title  "`), and Git strips trailing whitespace from the subject
it records, so the reported `message` and the actual commit subject differ:

```text
$ sdlc work-item new --file crlf.md --json
  "message": "WI-0002: request:   spaced: title  "
$ git log master --format='[%s]' -1
[WI-0002: request:   spaced: title]
```

The cli-work-item-new/v1 `message` is meant to be the commit's message; for such a file it is not, and the
subject keeps the leading spaces, unlike every `--title` request.

## Required behavior

`work-item new --file` uses the trimmed front-matter title in the `<id>: request: <title>` subject and in the
reported `message`, as the `--title` path does, so the reported `message` equals the recorded commit subject.
The file itself is still committed unchanged, byte for byte. A test commits a conforming file whose title has
leading and trailing spaces and asserts that the reported `message` equals the commit subject and that the
committed request is byte-identical to the file.

## Scope limits

Only the subject title of `work-item new --file`. Do not change the request document rule,
parseRequestDocument, the request schema, the response schema, or the bytes of the committed request.
