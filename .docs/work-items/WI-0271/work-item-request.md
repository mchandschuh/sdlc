---
title: "Agent guard: quotes in a comment or non-data heredoc body must not hide commands after a stripped data heredoc"
priority: high
authoredBy: sdlc-claude-entry WI-0102
fromRepository: sdlc
---


## Observed need

In the sdlc repository, WI-0102 ("stop the guard from analysing data heredocs") was merged as it is by the
user's decision. Its round-4 review left one high finding open: WI-0102-30000000_FIND-014, recorded in
`.docs/work-items/WI-0102/steps/WI-0102-30000000-review.yaml`.

The command rules in `.claude/hooks/sdlc-agent-guard.mjs` run on the command line after data heredoc
bodies are removed, using master's tokenizer (`simpleCommands`). That tokenizer reads some text as quoting
that bash does not:
- a shell comment, which the heredoc scanner skips, as bash does;
- the body of a heredoc that is not data, which the scanner keeps.

A quote or a trailing backslash in that text used to be balanced by a quote in the removed body. Without
the body, it now hides every command after the heredoc. Master blocks all of these reviewer inputs; WI-0102
allows them:
- `# don't\ncat > <scratch>/x.txt <<'EOF'\nit's\nEOF\ngit push origin master` (R4-B)
- `git commit -F - <<'EOF' # the reviewer's message\n...\nEOF\ngit push origin master` (R4-C)
- a comment after the terminator (R4-T)
- `# x \` on the operator line (R4-Q)
- a merge-as-is call after the terminator (R4-P)
- `wc -l <<'A'\ndon't\nA\ncat > <scratch>/x.txt <<'B'\nit's\nB\ngit push origin master` (R4-U, R4-V, R4-W)

bash 5.3.9 runs the line after the terminator. Evidence is in the WI-0102 worktree, under
`.claude/.scratch/WI-0102/reviewer-r4-*`.

## Required behavior

- Leave the command line unchanged, that is, analysed exactly as master does, whenever a skipped comment or
  a kept non-data heredoc body holds a `'`, `"`, backtick or backslash.
- Do not add a comment rule to `simpleCommands`, and add no new block rule.
- Add R4-B, R4-C, R4-T, R4-P and R4-U, or equivalent inputs, to a marked test that expects master's block
  reason, and record that each one fails on the WI-0102 guard as merged.

## Scope limits

- Only the guard's data-heredoc stripping, and its tests.
- FIND-015, master's tokenizer having no comment rule at all, is separate: it has its own draft,
  `WI-0102-sdlc-reviewer-guard-comment-quotes`.
