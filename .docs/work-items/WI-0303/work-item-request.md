---
title: "BUG: the agent guard reads a quote inside a shell comment as an opening quote and misses the commands after it"
priority: medium
authoredBy: sdlc-reviewer WI-0102
fromRepository: sdlc
---


## Observed need

Found in the sdlc repository while reviewing WI-0102 (review round 4, review task WI-0102-30000000, finding
WI-0102-30000000_FIND-015). The agent guard's tokenizer, `simpleCommands` in
`.claude/hooks/sdlc-agent-guard.mjs`, has no rule for shell comments. A `'` or `"` inside a comment (for
example `# don't`) opens a quoted word that runs to the next matching quote or to the end of the command line,
and a backslash at the end of a comment line joins the next line to the comment's last word. Every command
inside that span is invisible to the command rules, although bash ignores the comment and runs them.

On master's guard (and on the WI-0102 branch, where the line holds no heredoc), the Bash input

```text
# don't push yet
git push origin master
```

is allowed for every role, and bash runs the push. The reviewer's probe, run with master's guard
(`decide()` on the same hook input), allowed `cat > <scratch>/x.txt <<'EOF' # it's` + `hello` + `EOF` +
`git push origin master` (shape R4-F in the WI-0102 worktree's
`.claude/.scratch/WI-0102/reviewer-r4-probe-run-1.txt`). Agents often write comments with apostrophes in
multi-line Bash calls, so a guarded command after such a comment can pass without a block by accident.

## Required behavior

- The guard reads a `#` that starts a word outside quotes, outside a heredoc body and outside a command
  substitution's quoted text as the start of a comment that ends at the end of the line, as bash does, so
  quotes and backslashes inside a comment do not change how the following lines are split into commands.
- A guarded command on a line after a comment holding a quote, or after a comment ending in a backslash, is
  blocked with the reason it gets without the comment.
- `#` inside a word (for example `a#b`) or inside quotes is not a comment, as in bash.
- The decision for every existing guard test case stays the same.

## Scope limits

- Only the comment rule of the guard's tokenizer; no other guard rule is added, removed or relaxed.
- Heredoc handling belongs to WI-0102; quoting of backticks and `$(...)` inside single quotes belongs to
  WI-0245 and WI-0249.
- Tests run the guard with fixture input and never write to the live event log.
