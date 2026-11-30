---
title: "BUG: the agent guard reads backticks inside single quotes as a command substitution"
priority: medium
---


## Observed need

Re-queued by the dispatcher at the user's request with priority medium. It replaces the draft
WI-0110-sdlc-implementer-guard-backticks-in-single-quotes (priority low, requested by sdlc-implementer
WI-0110); the text below is that draft's.

Observed in the sdlc repository while reworking WI-0110 (context branch WI-0110-stability-improver-agent,
2026-11-30). The implementer's guard blocked a `sed -i` call that edited
`.docs/work-item-statuses/current-statuses.md`, giving the reason "no agent files work-item requests". The
sed expression was single-quoted and contained Markdown code spans, for example
``'s/... files requests with `sdlc work-item new` and .../.../'``. The shell treats backticks inside single
quotes as literal text, so nothing ran, but the guard analysed the code span as a command.

Reproduced with the guard alone (`node .claude/hooks/sdlc-agent-guard.mjs reviewer`, cwd `/tmp`). Each of
these exits 2 with "pushing is never allowed without the user's explicit approval", although none runs a
push:

- ``echo 'a `git push` b'``
- ``sed -i 's/x `git push` y/z/' f.txt``

This happened once in this run; it cost a retry with the Edit tool. Any agent that edits Markdown with
code spans through `sed`, `printf` or `echo` can hit it. WI-0102 covers heredoc bodies, not
single-quoted words, and WI-0199 covers quoted `<` and `>`, not backticks.

## Required behavior

- The guard does not treat a backtick inside a single-quoted word as the start of a command
  substitution: the text between the quotes is data, as the shell treats it.
- Backticks that are unquoted or inside double quotes are still analysed as command substitutions, as
  today, because the shell runs them.
- A test runs the guard on the two commands above and expects exit 0, and on ``echo "a `git push` b"`` and
  ``echo a `git push` b`` and expects exit 2.

## Scope limits

- Only the guard's quote handling for backticks changes; no role rule is added, removed or relaxed.
- Heredoc bodies stay with WI-0102.
