---
title: Check the agent guard's command splitter against a real shell parse and the recorded blocked calls
priority: medium
authoredBy: sdlc-implementer WI-0168
fromRepository: sdlc
---


## Observed need

Repository: sdlc. Found by WI-0168 (research of the reliability failure modes of automated SDLC systems). Its report,
`.docs/work-items/WI-0168/reliability-failure-modes.md` (on branch `WI-0168-reliability-guardrails` until WI-0168 is
merged), names this need as failure mode FM-04 "Controls bypassed through gaps in the guard's own parsing", which
threatens the system going off the rails (a command the guard means to block is allowed) and its resiliency (a
harmless command is blocked and the agent stops).

The agent guard (`.claude/hooks/sdlc-agent-guard.mjs`) decides from the text of a command line which Git and sdlc calls
it contains, by its own splitter (`simpleCommands`, `toolCalls`). Its header says it "is a best-effort backstop, not a
sandbox". Each place where the splitter reads the line differently from the shell has been found by an agent in a live
run and filed as its own bug:

- WI-0196: an unquoted command substitution cuts a Git call in two, so `git -C $(pwd) push origin master` is read as a
  call without a subcommand and allowed (active);
- WI-0198: the same for an unquoted `${...}` (active);
- WI-0199: a quoted `git config` value that starts with `<` or `>` is read as a redirection and the write is allowed
  (planned);
- WI-0245 and WI-0249: backticks and `$(...)` inside single quotes are read as substitutions, so a harmless command is
  blocked (planned and written);
- WI-0102: heredoc text that is written to a file is read as a command (active);
- WI-0253: `git reset <path>` on the primary branch is blocked as a replacement of its tip (written);
- WI-0271: a quote in a comment or in a non-data heredoc hides commands after a stripped data heredoc (written).

`.docs/process-reviews/2026-11-29.md` and `2026-11-30.md` count 10 to 40 distinct blocked calls per window in their
"Guard blocks" issues, and `.docs/process-reviews/2026-11-29.md`, issue "An agent removed the origin URL of the shared
repository", records a configuration write that the guard did not block. The guard's tests
(`tests/agent-definitions.test.ts`, `sdlc agent guard`) pin the cases found so far; nothing compares the splitter with
the shell over the constructs the shell allows, so the next defect is found by an agent, not by a test.

## Required behavior

- A conformance test of the guard's splitter that uses the shell as the oracle. For each command line of a corpus, it
  runs the line in a `bash` in which `git` and `sdlc` are shell functions that only print their arguments, and compares
  the Git and sdlc calls that bash made, with their subcommands, to the calls that `toolCalls` found.
- The corpus is made of (a) the command lines quoted in the requests of the work items listed above, and (b) lines
  generated from the constructs of the shell grammar that the splitter must handle (single and double quotes, `$(...)`,
  `${...}`, backticks, heredocs with quoted and unquoted delimiters, comments, line continuations, `;`, `&&`, `||`,
  pipes, subshells and redirections), each placed before, inside an option value of, and after a Git call that the
  guard blocks.
- The harness runs only harmless words: before it runs a line it refuses any command word other than `git`, `sdlc`,
  `echo`, `true`, `printf` and `cat` of a heredoc, so the oracle cannot change the machine, and it runs in a temporary
  directory.
- A difference is a failed test that names the line, the calls bash made and the calls the guard found. A difference that
  a work item above is fixing is listed in the harness under that work item's identifier as a known gap; a known gap that
  starts to agree fails the test so that its entry is removed, and a new difference fails the test.
- The test runs in the normal suite, in-process like the other guard checks (WI-0092), within the suite's time limits.

## Scope limits

- A test and its corpus only. It changes none of the guard's rules and fixes none of the defects above; each difference
  it finds that no listed work item covers is reported to the user as a finding or a new request.
- It does not make the guard a sandbox and does not replace the isolation in `.docs/agentic-sandboxing-phases.md`; it
  only keeps the splitter and the shell in agreement on what a command line contains.
- It never runs a command word that is not on the harmless list, and uses no network or provider.
- Keep the output of this work item to a medium size, at most 6 requirements and 15 test cases (the planner's
  `moderate` budget). When planning finds it larger, the planner splits it into additional work items instead of
  producing a large one.
